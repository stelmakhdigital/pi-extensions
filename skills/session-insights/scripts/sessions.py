"""Библиотека для анализа pi session-файлов (JSONL).

Сессии лежат в ~/.pi/agent/sessions/<encoded-cwd>--/<timestamp>_<uuid>.jsonl,
subagent-транскрипты — вложеннее (>=2 уровней под encoded-cwd каталогом).

Типы записей:
  session               — header: id, cwd, timestamp (ISO str)
  model_change          — {modelId, provider}
  thinking_level_change
  message               — {role: user|assistant|toolResult|system|bashExecution,
                           timestamp: int ms, content: [...]}
    assistant: model, provider, usage {input,output,reasoning,totalTokens,
              cacheRead,cacheWrite, cost {input,output,cacheRead,cacheWrite,total}}
    toolResult: toolCallId, toolName, isError
    bashExecution: command, output, exitCode, excludeFromContext
  custom                — служебные события (om и т.п.), data
  compaction            — {summary} — происходило уплотнение контекста
  context_edit

Контракт проверен на реальных сессиях (python 3.14, stdlib only, read-only).
"""

from __future__ import annotations

import json
import os
import re
import sys
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterator, Optional

AGENT_DIR = Path(os.environ.get("PI_CODING_AGENT_DIR") or "~/.pi/agent").expanduser()
SESSIONS_ROOT = Path(os.environ.get("SESSION_INSIGHTS_ROOT") or (AGENT_DIR / "sessions"))

_REL_RE = re.compile(r"^(\d+)([dwhm])$")

# Маркеры поправки человека: строка, с которой пользователь одёргивает агента.
# Только начало строки — иначе «again»/«не надо» внутри цитаты считается поправкой.
CORRECTION_RE = re.compile(
    r"^(нет,|не надо|не нужно|не так|не делай|хватит|перестань|зачем ты|"
    r"почему ты|я же (говорил|просил|сказал)|ещё раз|опять|откат|верни|no,|don't|"
    r"stop\b|why did you|i told you|i asked|again\b|we discussed)",
    re.IGNORECASE,
)

_SIG_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)
_SIG_PATH = re.compile(r"(?:/[\w.\-]+){2,}")
_SIG_HEX = re.compile(r"\b0x[0-9a-f]+\b|\b[0-9a-f]{6,}\b", re.I)
_SIG_NUM = re.compile(r"\d+(?:\.\d+)*")


def redact(text: str, limit: int = 120) -> str:
    """Свернуть изменчивое (uuid/hex/числа/пути), чтобы одно и то же событие
    с новым id или таймстемпом не считалось новым."""
    t = re.sub(r"\s+", " ", text or "").strip()
    t = _SIG_UUID.sub("<id>", t)
    t = _SIG_PATH.sub("<path>", t)
    t = _SIG_HEX.sub("<hex>", t)
    t = _SIG_NUM.sub("<n>", t)
    return t[:limit]


# «продолжай», «что дальше?», «готово» — подталкивание, а не правка. Без этого
# барьера rework набивается ими (на живой выборке было 275 срабатываний, и
# треть верхних строк — именно эти реплики).
NUDGE_RE = re.compile(
    r"^(продолжай|продолжи|далше|что дальше\??|готово|ок(?:ей)?|да|ну|го"
    r"|спасибо|ясно|понятно|хорошо|continue|keep going|go on|yes|no|ok)\W*$",
    re.IGNORECASE)


def is_nudge(text: str) -> bool:
    return len(text.strip()) < 24 and bool(NUDGE_RE.match(text.strip()))


def _words(text: str) -> list[str]:
    return re.findall(r"[\w_-]{3,}", (text or "").lower())


def text_sim(a: str, b: str) -> float:
    """Jaccard по словам: «повтор той же просьбы» без распознавания смысла."""
    wa, wb = set(_words(a)), set(_words(b))
    return len(wa & wb) / len(wa | wb) if wa and wb else 0.0


def echo_fragment(prev: str, text: str, n: int = 6) -> str:
    """Фрагмент предыдущего ответа ассистента, дословно повторённый пользователем
    (>= n слов подряд): правка вида «вот это вот — не надо». Корпус prev режется,
    иначе на длинных ответах проверка становится квадратичной.
    """
    pw = _words(prev[-4000:])
    tw = " " + " ".join(_words(text)) + " "
    for i in range(0, max(0, len(pw) - n + 1)):
        frag = " ".join(pw[i:i + n])
        if frag in tw:
            return frag
    return ""


def error_signature(text: str) -> str:
    return redact(text, 120)


def parse_when(value: str) -> datetime:
    """'7d'/'2w'/'3h'/'30m' (назад от сейчас) или ISO дата/датевремя -> aware UTC."""
    m = _REL_RE.match(value.strip())
    if m:
        n, unit = int(m.group(1)), m.group(2)
        delta = {"d": timedelta(days=n), "w": timedelta(weeks=n),
                 "h": timedelta(hours=n), "m": timedelta(minutes=n)}[unit]
        return datetime.now(timezone.utc) - delta
    v = value.strip().replace(" ", "T")
    if "T" not in v:
        v += "T00:00:00"
    if v.endswith("Z"):
        v = v[:-1] + "+00:00"
    dt = datetime.fromisoformat(v)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


# Первый user-промпт автоматических (не человек) сессий — обычно OM-роли:
# OBSERVER / EXTRACTOR / REFLECTOR / consolidator и т.п.
AUTOMATION_RE = re.compile(
    r"^you are (an|a|the) \w+ (for|of) "
    r"|^you are a consolidator"
    r"|^your job: fold the oldest observations")



def is_subagent_path(path: Path) -> bool:
    try:
        rel = path.relative_to(SESSIONS_ROOT)
    except ValueError:
        return False
    return len(rel.parts) > 2


def iter_session_files(include_subagents: bool = False) -> Iterator[Path]:
    if not SESSIONS_ROOT.exists():
        return
    for p in sorted(SESSIONS_ROOT.rglob("*.jsonl")):
        if not include_subagents and is_subagent_path(p):
            continue
        yield p


def iter_records(path: Path) -> Iterator[dict]:
    try:
        f = path.open("r", encoding="utf-8", errors="replace")
    except OSError:
        return
    with f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError:
                continue


# pi разворачивает вызов `/скилл` в user-сообщение с ТЕЛОМ скилла целиком.
# Это не текст пользователя: его надо считать отдельно (он стоит контекст на
# каждый вызов) и не путать с правилами/фактами.
SKILL_BLOCK_RE = re.compile(
    r'^\s*<skill name="([^"]+)"(?:[^>]*)>\n(.*?)(?:\n</skill>|$)(?:\n\n(.*))?$', re.S)


def split_skill_block(text: str):
    """(тело_скилла_или_None, остаток_сообщения)."""
    m = SKILL_BLOCK_RE.match(text or "")
    if not m:
        return None, text
    return (m.group(1), len(m.group(2))), (m.group(3) or "").strip()


@dataclass
class SessionSummary:
    path: Path
    id: str = ""
    cwd: str = ""
    started_at: Optional[datetime] = None
    last_at: Optional[datetime] = None
    is_subagent: bool = False

    models: set = field(default_factory=set)
    user_count: int = 0
    assistant_count: int = 0
    tool_call_count: int = 0
    tool_result_count: int = 0
    error_count: int = 0
    bash_exec_count: int = 0
    bash_fail_count: int = 0
    compaction_count: int = 0
    is_automation: bool = False  # первый промпт — известный авто-ран (OM-извлечение и т.п.)
    skill_injections: list = field(default_factory=list)  # (имя скилла, символов тела)

    cost_total: float = 0.0
    cost_cache_read: float = 0.0
    cost_cache_write: float = 0.0
    tok_input: int = 0
    tok_output: int = 0
    tok_cache_read: int = 0
    tok_cache_write: int = 0

    errors_by_tool: dict = field(default_factory=dict)   # tool -> count
    error_sig_by_tool: dict = field(default_factory=dict)  # tool -> Counter(сигнатур)
    tool_output_max: dict = field(default_factory=dict)  # tool -> max len(content)
    tool_output_total: int = 0
    correction_count: int = 0
    first_error_turn: int = 0        # номер хода модели при первой ошибке инструмента (0 = не было)
    first_correction_turn: int = 0   # то же для первой правки пользователя
    corrections: list = field(default_factory=list)      # строки-поправки пользователя
    implicit_corrections: list = field(default_factory=list)  # (kind, строка): repeat/echo/rework
    skill_loads: list = field(default_factory=list)       # имя скилла на каждый открытый SKILL.md
    full_reads: list = field(default_factory=list)        # пути, прочитанные целиком (без offset)
    tool_call_total: int = 0
    ctx_turns: list = field(default_factory=list)   # размер контекста на каждом ходе модели
    last_turn_out: int = 0      # токены ответа последнего хода модели
    last_turn_calls: int = 0    # сколько тулзов было в том же ходе
    retries: int = 0  # повтор вызова с теми же аргументами сразу после его ошибки
    _failed_key: Optional[tuple] = None  # (name, args[:100]) упавшего вызова

    user_texts: list = field(default_factory=list)

    @property
    def message_count(self) -> int:
        return self.user_count + self.assistant_count + self.tool_result_count

    @property
    def short_id(self) -> str:
        return self.id[:8] if self.id else ""


def _extract_text(content) -> str:
    if not isinstance(content, list):
        return ""
    return "\n".join(c.get("text") or ""
                     for c in content
                     if isinstance(c, dict) and c.get("type") == "text")


def summarize_session(path: Path) -> Optional[SessionSummary]:
    s = SessionSummary(path=path)
    s.is_subagent = is_subagent_path(path)
    calls: dict = {}  # toolCallId -> (name, args[:100])
    # имплицитные поправки: человек редко пишет «нет, не так», чаще молча
    # повторяет просьбу, цитирует неудачный фрагмент или видит повторный вызов
    # того же инструмента с теми же аргументами. CORRECTION_RE ловит единицы
    # фраз на сотню сессий, то есть Шаг 2 SKILL.md опирается на пустую выборку.
    keys_seen: set = set()
    pending_text = ""      # текст user-хода, после которого ждём повтора вызова
    last_asst = ""         # последний текст ассистента — для цитат-правок
    last_ts = None         # метка последней записи любого роли — для «перебивания»
    for rec in iter_records(path):
        t = rec.get("type")
        if t == "session":
            s.id = rec.get("id", "")
            s.cwd = rec.get("cwd", "")
            ts = rec.get("timestamp")
            if isinstance(ts, str):
                try:
                    dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
                    s.started_at = dt.astimezone(timezone.utc)
                    s.last_at = s.started_at
                except ValueError:
                    pass
        elif t == "compaction":
            s.compaction_count += 1
        elif t == "message":
            m = rec.get("message") or {}
            role = m.get("role")
            mts = m.get("timestamp")
            prev_ts = last_ts
            if isinstance(mts, (int, float)):
                s.last_at = datetime.fromtimestamp(mts / 1000.0, tz=timezone.utc)
                last_ts = mts
            if role == "user":
                s.user_count += 1
                text = _extract_text(m.get("content"))
                if text:
                    inj, rest = split_skill_block(text)
                    if inj:
                        s.skill_injections.append(inj)
                        text = rest
                if text:
                    s.user_texts.append(text)
                    flat = re.sub(r"\s+", " ", text).strip()
                    prev = s.user_texts[-2] if len(s.user_texts) > 1 else ""
                    nudge = is_nudge(flat)
                    if len(flat) > 12 and not nudge and prev \
                            and text_sim(prev, text) >= 0.6:
                        s.implicit_corrections.append(("repeat", flat[:160]))
                    elif last_asst and not nudge and echo_fragment(last_asst, text):
                        s.implicit_corrections.append(("echo", flat[:160]))
                    pending_text = (flat[:160] if s.tool_call_count and not nudge
                                    and len(flat) >= 24
                                    # реплика вразрез (пока агент ещё работал), а не
                                    # ответ на его вопрос: иначе rework набивается
                                    # обычными «ну и дальше что там с этим файлом»
                                    and prev_ts is not None
                                    and isinstance(mts, (int, float))
                                    and (mts - prev_ts) / 1000.0 <= 20 else "")
                    if len(s.user_texts) == 1 and AUTOMATION_RE.match(
                            re.sub(r"\s+", " ", s.user_texts[0].lower())):
                        s.is_automation = True
                    for cline in text.splitlines():
                        cline = cline.strip()
                        if cline and CORRECTION_RE.match(cline):
                            s.correction_count += 1
                            s.corrections.append(re.sub(r"\s+", " ", cline)[:160])
                            if not s.first_correction_turn:
                                s.first_correction_turn = s.assistant_count
            elif role == "assistant":
                s.assistant_count += 1
                last_asst = _extract_text(m.get("content")) or last_asst
                if m.get("model"):
                    s.models.add(m["model"])
                u = m.get("usage") or {}
                cost = u.get("cost") or {}
                s.cost_total += float(cost.get("total") or 0)
                s.cost_cache_read += float(cost.get("cacheRead") or 0)
                s.cost_cache_write += float(cost.get("cacheWrite") or 0)
                s.tok_input += int(u.get("input") or 0)
                s.tok_output += int(u.get("output") or 0)
                s.tok_cache_read += int(u.get("cacheRead") or 0)
                s.tok_cache_write += int(u.get("cacheWrite") or 0)
                # размер контекста этого хода: сколько модель реально прочитала,
                # чтобы попасть в него (вход + кэш). Именно с этим размером
                # конкурирует любой always-on текст.
                s.ctx_turns.append(int(u.get("input") or 0) + int(u.get("cacheRead") or 0)
                                   + int(u.get("cacheWrite") or 0))
                s.last_turn_out = int(u.get("output") or 0)
                s.last_turn_calls = 0
                for c in m.get("content") or []:
                    if isinstance(c, dict) and c.get("type") == "toolCall":
                        s.tool_call_count += 1
                        s.tool_call_total += 1
                        s.last_turn_calls += 1
                        key = (c.get("name", "?"), str(c.get("arguments") or "")[:100])
                        if pending_text and key in keys_seen:
                            # агент зациклился на том же вызове после реплики человека
                            s.implicit_corrections.append(("rework", pending_text))
                            pending_text = ""
                        keys_seen.add(key)
                        if c.get("name") == "read":
                            sp = str((c.get("arguments") or {}).get("path") or "")
                            if sp.endswith("/SKILL.md") and "/" in sp:
                                # авто-загрузка скилла моделью (не /скилл)
                                s.skill_loads.append(sp.rsplit("/", 2)[-2])
                            if sp and not (c.get("arguments") or {}).get("offset"):
                                s.full_reads.append(sp)
                        if c.get("id"):
                            calls[c["id"]] = key
                        if key == s._failed_key:
                            s.retries += 1
                            s._failed_key = None
            elif role == "toolResult":
                s.tool_result_count += 1
                tool = m.get("toolName", "?")
                text = _extract_text(m.get("content"))
                s.tool_output_max[tool] = max(s.tool_output_max.get(tool, 0), len(text))
                s.tool_output_total += len(text)
                if m.get("isError"):
                    s.error_count += 1
                    if not s.first_error_turn:
                        s.first_error_turn = s.assistant_count
                    s.errors_by_tool[tool] = s.errors_by_tool.get(tool, 0) + 1
                    sig = error_signature(text)
                    if sig:
                        s.error_sig_by_tool.setdefault(tool, Counter())[sig] += 1
                    s._failed_key = calls.get(m.get("toolCallId"))
            elif role == "bashExecution":
                s.bash_exec_count += 1
                if (m.get("exitCode") or 0) != 0 or m.get("cancelled"):
                    s.bash_fail_count += 1
    if not s.id:
        return None
    return s


@dataclass
class Filters:
    since: Optional[datetime] = None
    until: Optional[datetime] = None
    # Окно «по коду», а не «по активности»: `since` считает по последней
    # активности, поэтому в него попадают сессии, начатые на прошлой версии
    # плагина, и месячная частота смешивает разные сборки guard'ов.
    # started_since отсекает по дате начала сессии (обычно — по дате коммита).
    started_since: Optional[datetime] = None
    cwd_substrs: list = field(default_factory=list)
    min_cost: Optional[float] = None
    errors_only: bool = False
    # дети — только по явному флагу скрипта (--with-subagents): deep-пути это и
    # снапшоты .safe-compact/raw.jsonl, то есть дубликат той же сессии
    include_subagents: bool = False
    include_automation: bool = False

    def matches(self, s: SessionSummary) -> bool:
        # Окно по последней активности, а не по дате начала: долгая сессия,
        # начатую неделю назад и живую сегодня, `--since 1d` обязан показать —
        # это как раз самый дорогой прогон окна. По started_at она молча выпадала
        # (на живой выборке: 3 из 12 сессий суток не попадали в дайджест).
        last = s.last_at or s.started_at
        if self.since and last and last < self.since:
            return False
        if self.started_since:
            if not s.started_at or s.started_at < self.started_since:
                return False
        if self.until and s.started_at and s.started_at > self.until:
            return False
        if self.cwd_substrs:
            cwd = (s.cwd or "").lower()
            if not any(sub.lower() in cwd for sub in self.cwd_substrs):
                return False
        if self.min_cost is not None and s.cost_total < self.min_cost:
            return False
        if self.errors_only and s.error_count == 0:
            return False
        if not self.include_automation and s.is_automation:
            return False
        return True

    @classmethod
    def from_args(cls, args) -> "Filters":
        f = cls()
        f.since = parse_when(args.since) if getattr(args, "since", None) else None
        f.until = parse_when(args.until) if getattr(args, "until", None) else None
        f.started_since = (parse_when(args.started_since)
                           if getattr(args, "started_since", None) else None)
        f.cwd_substrs = list(getattr(args, "cwd", []) or [])
        f.min_cost = getattr(args, "min_cost", None)
        f.errors_only = bool(getattr(args, "errors_only", False))
        f.include_automation = bool(getattr(args, "all", False))
        # дети (deep-пути: снапшоты .safe-compact, вложенные транскрипты) — только
        # по явному флагу: иначе дубликат сессии считается отдельной сессией
        f.include_subagents = bool(getattr(args, "with_subagents", False))
        return f


def load_summaries(filters: Filters) -> list:
    out = []
    for path in iter_session_files(include_subagents=filters.include_subagents):
        s = summarize_session(path)
        if s and filters.matches(s):
            out.append(s)
    out.sort(key=lambda x: x.started_at or datetime.min.replace(tzinfo=timezone.utc),
             reverse=True)
    return out


def fmt_money(x: float) -> str:
    return f"${x:.4f}" if 0 < x < 0.01 else (f"${0:.2f}" if x == 0 else f"${x:,.2f}")


def fmt_ts(dt) -> str:
    return "?" if not dt else dt.astimezone().strftime("%Y-%m-%d %H:%M")
