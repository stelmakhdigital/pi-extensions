#!/usr/bin/env python3
"""Журнал вмешательств в harness: что заметили, что поменяли, помогло ли.

Один файл (по умолчанию ~/.pi/agent/session-insights/ledger.md, перекатывается
SESSION_INSIGHTS_LEDGER, а её — флагом --file у любой команды). Запись заводится
ДО правки, verdict выставляется после замера. Формат — markdown, чтобы читался
глазами и правил руками.

Запись:

    ### <id> (<дата>)
    cue:        форма ситуации, по которой срабатывает (не факты одной задачи)
    component:  agents-md | skill | snippet | script | tool | guard | subagent
    lesson:     что именно сделано с harness
    evidence:   сессии/числа из digest, на которые это опирается
    confidence: high | medium | low (+ почему)
    check:      pattern="<regex>" scope=<подстрока cwd, можно список через запятую> window=14d
    verdict:    adopted <дата> | helped | hurt | no observed effect | confounded

Правила (из практики контрастных прогонов, см. SKILL.md):
- evidence обязателен: без ссылки на сессии/числа запись не заводится;
- verdict `confounded` предпочитать, когда за то же окно принято несколько
  записей или наблюдений меньше 5 на сторону;
- «нет записи» — легальный исход, выдуманная атрибуция отравляет журнал;
- запись в «до»/«после» идёт по ЗАПИСЯМ сессии, а не по файлу целиком: долгая
  сессия, пережившая дату принятия, попадает на обе стороны по своим меткам
  времени (`split_hits`); файл без меток считается по дате начала сессии;
- вердикт считается относительно control-группы (те же окна, сессии вне scope
  правки): за окно меняется состав работы и модель, и фоновый сдвиг паттерна
  в контроле объясняет разницу не хуже правки (`relative_change`);
- смена модели в окне сравнения — confounder по построению (`--ignore-model-shift`
  выключает проверку, если хочется увидеть сырые числа);
- check ищет pattern по всему jsonl сессии, включая текст, который обсуждает саму
  ошибку (мои же правки session-insights повышают частоту «oldText»). Берите
  pattern из буквального текста ошибки (`Could not find (the exact text|edit)`),
  а не из свободной формулировки, и смотрите на числа before/after, а не только
  на suggested verdict.

Команды:
  ledger.py list
  ledger.py recall [--cwd <путь проекта>] [--cue "<форма ситуации>"]
                # читать ДО анализа: что журнал уже знает про этот проект и
                # эту форму; подсказывает дубли cue и уже провалившиеся правки
  ledger.py add --id ... --cue ... --component ... --lesson ... --evidence ... \
                [--confidence ...] [--check ...] [--scope ...] [--window 14d]
  ledger.py adopt --id ...            # фиксирует дату принятия
  ledger.py verdict --id ... --verdict helped [--note ...]
  ledger.py check [--id ...] [--window 60] [--json]  # частота паттерна до/после принятия
  ledger.py prune [--stale 90] [--verdicts hurt,reverted] [--dry-run]
                # протухшие записи уносятся в <ledger>-archive.md, журнал не разрастается
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sessions as S

LEDGER = Path(os.environ.get("SESSION_INSIGHTS_LEDGER")
              or (S.AGENT_DIR / "session-insights" / "ledger.md"))

HEADER = """# Журнал вмешательств в harness

Запись заводится ДО правки (cue/lesson/evidence/confidence), `verdict` — после
замера `ledger.py check`. См. skills/session-insights/SKILL.md.
"""

FIELD_RE = re.compile(r"^(cue|component|lesson|evidence|confidence|check|verdict|note):\s*(.*)$", re.M)


def parse(text: str) -> list[dict]:
    entries = []
    for chunk in re.split(r"(?m)^### ", text)[1:]:
        head, _, body = chunk.partition("\n")
        m = re.match(r"^(\S+)(?:\s*\(([^)]*)\))?", head.strip())
        if not m:
            continue
        e = {"id": m.group(1), "date": m.group(2) or ""}
        for k, v in FIELD_RE.findall(body):
            e[k] = v.strip()
        entries.append(e)
    return entries


def load(path: Path | None = None) -> list[dict]:
    path = LEDGER if path is None else path
    if not path.is_file():
        return []
    return parse(path.read_text(encoding="utf-8", errors="replace"))


def render_entry(e: dict) -> str:
    lines = [f"### {e['id']} ({e.get('date') or datetime.now(timezone.utc).strftime('%Y-%m-%d')})"]
    for key in ("cue", "component", "lesson", "evidence", "confidence", "check", "verdict", "note"):
        if e.get(key):
            lines.append(f"{key}: {e[key]}")
    return "\n".join(lines) + "\n"


def append(entry: dict, path: Path | None = None) -> None:
    path = LEDGER if path is None else path
    path.parent.mkdir(parents=True, exist_ok=True)
    new = not path.is_file()
    with path.open("a", encoding="utf-8") as f:
        if new:
            f.write(HEADER + "\n")
        f.write("\n" + render_entry(entry))


def patch_fields(entry_id: str, fields: dict[str, str], path: Path | None = None) -> bool:
    """Меняет поля одной записи прямо в тексте файла, всё остальное не трогая.

    Пересборка файла из parse() для этого не годилась: parse знает восемь полей и
    блоки с заголовком `### id (...)`, поэтому ручной текст между записями, свои
    поля и текст до первой записи молча пропадали из durable-журнала после
    `check --apply`.
    """
    path = LEDGER if path is None else path
    if not path.is_file():
        return False
    text = path.read_text(encoding="utf-8", errors="replace")
    parts = _split_blocks(text)
    changed = False
    for i in range(2, len(parts), 2):
        head, sep, rest = parts[i].partition("\n")
        if not sep:
            continue
        m = re.match(r"^(\S+)", head.strip())
        if not m or m.group(1) != entry_id:
            continue
        for field, value in fields.items():
            line = f"{field}: {value}"
            line_re = re.compile(rf"^{re.escape(field)}:.*$", re.M)
            rest = (line_re.sub(lambda _m: line, rest, count=1) if line_re.search(rest)
                    else rest.rstrip("\n") + f"\n{line}\n")
        parts[i] = head + sep + rest
        changed = True
        break
    if not changed:
        return False
    path.write_text("".join(parts), encoding="utf-8")
    return True


def _day(e: dict) -> datetime | None:
    for key in ("verdict", "date"):
        m = re.search(r"(\d{4}-\d{2}-\d{2})", e.get(key) or "")
        if m:
            return datetime.strptime(m.group(1), "%Y-%m-%d").replace(tzinfo=timezone.utc)
    return None


def _pattern_of(e: dict) -> tuple[str | None, str, int]:
    """(regex, scope, window_days) из поля check."""
    check = e.get("check") or ""
    m = re.search(r'pattern="([^"]+)"', check)
    scope = re.search(r"scope=(\S+)", check)
    win = re.search(r"window=(\d+)d", check)
    return (m.group(1) if m else None,
            scope.group(1) if scope else "",
            int(win.group(1)) if win else 14)


def _rec_dt(rec: dict) -> datetime | None:
    """Время записи: ISO у header `session`, epoch ms у сообщений."""
    ts = rec.get("timestamp")
    if isinstance(ts, str):
        try:
            return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(timezone.utc)
        except ValueError:
            return None
    m = rec.get("message")
    mts = m.get("timestamp") if isinstance(m, dict) else None
    if isinstance(mts, (int, float)):
        return datetime.fromtimestamp(mts / 1000.0, tz=timezone.utc)
    return None


_HITS_CACHE: dict = {}


def split_hits(path: Path, start: datetime, day: datetime, rx) -> dict:
    """Совпадения и число записей по ЗАПИСЯМ, а не по файлу целиком.

    Прежняя мерка брала файл целиком и клала сессию в «до» или «после» по дате её
    начала: сессия, начатая за день до принятия и жившая неделю после, складывала
    все свои послеправочные ошибки в «до» (у нас сессии живут днями и по
    тысячам сообщений). Файл без разбора по jsonl (ручные заметки, текстовые
    фикстуры) меток не даёт: labeled=False, вызывающий решает по started_at.

    Кэш — потому что control-группа читает те же файлы по каждой записи журнала.
    """
    key = (str(path), start, day, rx.pattern)
    if key in _HITS_CACHE:
        return _HITS_CACHE[key]
    out = {"before_hits": 0, "after_hits": 0, "before_recs": 0, "after_recs": 0,
           "labeled": False, "whole": 0}
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return out
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        dt = _rec_dt(rec) if isinstance(rec, dict) else None
        if dt is None:
            continue
        out["labeled"] = True
        n = len(rx.findall(line))
        if dt < start:
            continue
        if dt < day:
            out["before_recs"] += 1
            out["before_hits"] += n
        else:
            out["after_recs"] += 1
            out["after_hits"] += n
    if not out["labeled"]:
        out["whole"] = len(rx.findall(text))
    _HITS_CACHE[key] = out
    return out


def _models_by_side(summaries, day: datetime, span: timedelta) -> tuple[dict, dict]:
    """модель -> число сессий на стороне (по дате начала сессии)."""
    b: dict[str, int] = {}
    a: dict[str, int] = {}
    for s in summaries:
        if not s.started_at:
            continue
        side = b if day - span <= s.started_at < day else (a if s.started_at >= day else None)
        if side is None:
            continue
        for m in (getattr(s, "models", None) or {""}):
            side[m] = side.get(m, 0) + 1
    return b, a


def model_confounder(summaries, day: datetime, span: timedelta) -> str:
    """Почему частота могла сдвинуться не из-за правки, а из-за смены модели."""
    b, a = _models_by_side(summaries, day, span)
    if not b or not a:
        return ""
    only_b = [m for m in b if m not in a and b[m] >= 2]
    only_a = [m for m in a if m not in b and a[m] >= 2]
    if only_b or only_a:
        bits = [f"{m} только {'до' if m in only_b else 'после'} ({b.get(m) or a.get(m)} сессий)"
                for m in only_b + only_a]
        return "в окне менялась модель: " + "; ".join(bits)
    top_b = max(b.items(), key=lambda kv: kv[1])
    top_a = max(a.items(), key=lambda kv: kv[1])
    if top_b[0] != top_a[0]:
        return (f"основная модель разная: до {top_b[0]} ({top_b[1]}), "
                f"после {top_a[0]} ({top_a[1]})")
    return ""


def _split_blocks(text: str) -> list[str]:
    """[преамбула, '### ', тело, '### ', тело, ...] — как журнал видит patch_fields."""
    return re.split(r"(?m)(^### )", text)


def _block_id(head: str) -> str:
    m = re.match(r"^(\S+)", head.strip())
    return m.group(1) if m else ""


def remove_entries(ids: list[str], path: Path | None = None) -> list[str]:
    """Вырезает записи из журнала, возвращает их исходный текст (для архива)."""
    path = LEDGER if path is None else path
    if not path.is_file():
        return []
    wanted = set(ids)
    parts = _split_blocks(path.read_text(encoding="utf-8", errors="replace"))
    kept, moved = [parts[0]], []
    for i in range(1, len(parts), 2):
        body = parts[i] + parts[i + 1] if i + 1 < len(parts) else parts[i]
        if _block_id(body[3:].partition("\n")[0]) in wanted:
            moved.append(body.rstrip("\n") + "\n")
        else:
            kept.append(body)
    if moved:
        path.write_text("".join(kept), encoding="utf-8")
    return moved


_WORDS_RE = re.compile(r"[a-zа-яё0-9]{4,}")


def cue_sim(a: str, b: str) -> float:
    """Jaccard по значимым словам cue: форма ситуации, а не совпадение подстроки."""
    wa = set(_WORDS_RE.findall((a or "").lower()))
    wb = set(_WORDS_RE.findall((b or "").lower()))
    if not wa or not wb:
        return 0.0
    return len(wa & wb) / len(wa | wb)


def _open(e: dict) -> bool:
    v = (e.get("verdict") or "").lower()
    return v.startswith("proposed") or v.startswith("adopted")


def recall(cwd: str = "", cue: str = "", limit: int = 10) -> dict:
    """Что журнал уже знает к этому прогону: записи проекта, похожие формы,
    возможные дубли. Журнал раньше только писали — правка, уже получившая
    `hurt`, могла заводиться заново в каждом новом проекте.
    """
    entries = load()
    cwd_l = (cwd or "").lower()
    for e in entries:
        scope = (_pattern_of(e)[1] or "").lower()
        text = " ".join(e.get(k) or "" for k in ("cue", "lesson", "evidence")).lower()
        e["project_match"] = bool(scope and any(p in cwd_l for p in scope.split(",") if p)) or bool(
            cwd_l and any(w in text for w in _WORDS_RE.findall(cwd_l)))
        e["cue_sim"] = round(cue_sim(cue, e.get("cue", "")), 2) if cue else 0.0
    entries.sort(key=lambda e: (not e["project_match"], -e["cue_sim"], not _open(e)))
    # дубли интересны и когда одна из форм уже проверена: «ты предлагаешь то, что
    # уже получило hurt» — ровно ради этого журнал и читают
    dupes = [(a["id"], b["id"]) for i, a in enumerate(entries) for b in entries[i + 1:]
             if (_open(a) or _open(b))
             and cue_sim(a.get("cue", ""), b.get("cue", "")) >= 0.5]
    return {"ledger": str(LEDGER), "entries": entries[:limit], "total": len(entries),
            "open": sum(1 for e in entries if _open(e)),
            "duplicate_cues": dupes}


def measure_change(e: dict, summaries, window_override: int | None = None,
                   ignore_model_shift: bool = False) -> dict:
    """Частота паттерна в сессиях до и после даты принятия (грубый A/B)."""
    pattern, scope, win_days = _pattern_of(e)
    if window_override:
        win_days = window_override
    day = _day(e)
    out = {"id": e["id"], "pattern": pattern, "scope": scope, "window_days": win_days,
           "since": day.strftime("%Y-%m-%d") if day else None}
    if not pattern or not day:
        out["verdict_suggested"] = "confounded"
        out["why"] = "нет поля check=\"pattern=...\" или даты принятия — мерить нечем"
        return out
    try:
        rx = re.compile(pattern, re.IGNORECASE)
    except re.error as exc:  # битый pattern в check не должен ронять весь check
        out["verdict_suggested"] = "confounded"
        out["why"] = f"битый regex в check: {exc}"
        return out
    span = timedelta(days=win_days)
    start = day - span

    before = after = 0
    before_hits = after_hits = 0
    ctrl_before = ctrl_after = 0
    ctrl_before_hits = ctrl_after_hits = 0
    straddling = 0
    for s in summaries:
        if not s.started_at:
            continue
        cwd = (s.cwd or "").lower()
        in_scope = not scope or any(p in cwd for p in scope.lower().split(",") if p)
        h = split_hits(s.path, start, day, rx)
        if not h["labeled"]:
            side_b = start <= s.started_at < day
            side_a = s.started_at >= day
            b, a = (h["whole"], 0) if side_b else ((0, h["whole"]) if side_a else (0, 0))
            rec_b, rec_a = side_b, side_a
        else:
            b, a = h["before_hits"], h["after_hits"]
            rec_b, rec_a = h["before_recs"], h["after_recs"]
        if in_scope:
            if rec_b:
                before += 1
                before_hits += b
            if rec_a:
                after += 1
                after_hits += a
            if rec_b and rec_a:
                straddling += 1
        else:
            if rec_b:
                ctrl_before += 1
                ctrl_before_hits += b
            if rec_a:
                ctrl_after += 1
                ctrl_after_hits += a
    out.update({"before_sessions": before, "before_hits": before_hits,
                "after_sessions": after, "after_hits": after_hits,
                "straddling_sessions": straddling})
    if before < 5 or after < 5:
        out["verdict_suggested"] = "confounded"
        out["why"] = f"на одной стороне {min(before, after)} сессий (<5) — сравнение незначимо"
        return out
    rb = before_hits / before
    ra = after_hits / after
    out.update({"before_per_session": round(rb, 3), "after_per_session": round(ra, 3)})

    # Control: те же календарные окна, но сессии вне scope правки. За 14 дней
    # меняется не только правка — меняется состав работы, модель, проект; если
    # фоновая частота паттерна сдвинулась и в контроле, списывать сдвиг на
    # правку нельзя. Вердикт считается относительно контроля, а не от «до».
    rel = (ra / rb) if rb else None
    if not scope:
        out["control_note"] = ("в записи нет scope=... — контрольной группы неоткуда "
                               "взять, вердикт по сырым частотам")
    elif ctrl_before >= 5 and ctrl_after >= 5:
        cb = ctrl_before_hits / ctrl_before
        ca = ctrl_after_hits / ctrl_after
        out["control_sessions"] = [ctrl_before, ctrl_after]
        out["control_per_session"] = [round(cb, 3), round(ca, 3)]
        if cb > 0:
            ratio = ca / cb
            out["control_ratio"] = round(ratio, 2)
            if rb > 0:
                rel = (ra / rb) / ratio
                out["relative_change"] = round(rel, 2)

    if rb == 0 and ra == 0:
        out["verdict_suggested"] = "confounded"
        out["why"] = (f"паттерн не встречался ни до ни после в окне {win_days}д — "
                      f"либо правка не работала, либо окно узкое (пересчитай с --window 60)")
    elif rb == 0:
        out["verdict_suggested"] = "hurt"
        out["why"] = "до принятия паттерн не встречался, после появился"
    elif rel is not None and rel <= 0.7:
        out["verdict_suggested"] = "helped"
    elif rel is not None and rel >= 1.3:
        out["verdict_suggested"] = "hurt"
    else:
        out["verdict_suggested"] = "no observed effect"
    same_window = [x["id"] for x in load()
                   if x["id"] != e["id"] and x["id"]
                   and _day(x) and abs((_day(x) - day).days) <= win_days]
    if same_window:
        out["verdict_suggested"] = "confounded"
        out["why"] = (f"за то же окно принято ещё: {', '.join(same_window)} — "
                      f"эффект не изолирован")
    mc = "" if ignore_model_shift else model_confounder(summaries, day, span)
    if mc:
        out["model_confounder"] = mc
        out["verdict_suggested"] = "confounded"
        out["why"] = mc + " — разница частот может быть эффектом модели"
    return out


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--file", metavar="PATH",
                        help="файл журнала (приоритет над SESSION_INSIGHTS_LEDGER)")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("list", help="показать записи", parents=[common])
    sp.add_argument("--json", action="store_true")

    sp = sub.add_parser("recall", help="что журнал уже знает (читать до нового анализа)",
                        parents=[common])
    sp.add_argument("--cwd", default="", help="путь проекта: подтянет его scope и упоминания")
    sp.add_argument("--cue", default="", help="форма ситуации черновика — поиск похожих cue")
    sp.add_argument("--limit", type=int, default=10)
    sp.add_argument("--json", action="store_true")

    sp = sub.add_parser("prune", help="унести протухшие записи в архив", parents=[common])
    sp.add_argument("--stale", type=int, default=90, help="дней с даты записи/вердикта")
    sp.add_argument("--verdicts", default="hurt,reverted",
                    help="verdict'ы через запятую (открытые записи не трогает)")
    sp.add_argument("--dry-run", action="store_true")

    sp = sub.add_parser("add", help="завести запись (верификация обязательна)",
                        parents=[common])
    for name in ("id", "cue", "component", "lesson", "evidence"):
        sp.add_argument(f"--{name.replace('-', '_')}", required=True)
    sp.add_argument("--confidence", default="low")
    sp.add_argument("--check", help="regex частоты, по которой потом мерим эффект")
    sp.add_argument("--scope", default="", help="подстрока cwd для замера")
    sp.add_argument("--window", type=int, default=14, help="окно замера, дней")

    sp = sub.add_parser("adopt", help="зафиксировать дату принятия", parents=[common])
    sp.add_argument("--id", required=True)

    sp = sub.add_parser("verdict", help="выставить verdict вручную", parents=[common])
    sp.add_argument("--id", required=True)
    sp.add_argument("--verdict", required=True,
                    choices=["helped", "hurt", "no observed effect", "confounded", "reverted"])
    sp.add_argument("--note")

    sp = sub.add_parser("check", help="частота паттерна до/после даты принятия",
                        parents=[common])
    sp.add_argument("--id")
    sp.add_argument("--since", default="120d", help="окно сессий для сравнения (default 120d)")
    sp.add_argument("--window", type=int,
                    help="перекрыть окно записи (когда паттерн реже, чем окно)")
    sp.add_argument("--ignore-model-shift", action="store_true",
                    help="не считать смену модели confounder'ом (числа всё равно смотреть руками)")
    sp.add_argument("--apply", action="store_true",
                    help="записать suggested verdict в журнал")
    sp.add_argument("--json", action="store_true")

    args = p.parse_args()
    global LEDGER
    if args.file:
        LEDGER = Path(args.file)
    entries = load()

    if args.cmd == "list":
        if args.json:
            print(json.dumps(entries, ensure_ascii=False, indent=1))
        elif not entries:
            print(f"Журнал пуст ({LEDGER}).")
        else:
            for e in entries:
                print(render_entry(e))
        return 0

    if args.cmd == "recall":
        r = recall(args.cwd, args.cue, args.limit)
        if args.json:
            print(json.dumps(r, ensure_ascii=False, indent=1))
        elif not r["entries"]:
            print(f"Журнал пуст ({r['ledger']}) — ни одна правка ещё не проверялась.")
        else:
            print(f"Журнал: {r['ledger']} (записей {r['total']}, открытых {r['open']})")
            for e in r["entries"]:
                tags = (["проект"] if e["project_match"] else []) \
                    + ([f"cue~{e['cue_sim']}"] if e["cue_sim"] else [])
                print(f"- {e['id']} [{e.get('verdict', '?')}] {e.get('component', '')}"
                      + (f" ({', '.join(tags)})" if tags else ""))
                print(f"    cue: {(e.get('cue') or '')[:140]}")
                if not _open(e):
                    print(f"    урок: {(e.get('lesson') or '')[:140]}")
            if r["duplicate_cues"]:
                print("\nЗаписи с похожим cue — возможно, это одно правило в двух "
                      "формулировках или уже проверенная форма:")
                for a, b in r["duplicate_cues"]:
                    print(f"    {a} ~ {b}")
        return 0

    if args.cmd == "prune":
        verdicts = [v.strip().lower() for v in args.verdicts.split(",") if v.strip()]
        cutoff = datetime.now(timezone.utc) - timedelta(days=args.stale)
        ids = [e["id"] for e in entries
               if e.get("id") and not _open(e)
               and (e.get("verdict") or "").lower().split()[0] in verdicts
               and _day(e) and _day(e) < cutoff]
        if not ids:
            print(f"Нечего уносить: verdicts {verdicts} старше {args.stale}д "
                  f"(открытые записи prune не трогает).")
            return 0
        if args.dry_run:
            print("к уносу: " + ", ".join(ids))
            return 0
        moved = remove_entries(ids)
        arch = LEDGER.with_name(LEDGER.stem + "-archive.md")
        if not arch.is_file():
            arch.write_text("# Архив журнала вмешательств\n\n"
                            "Унесено `ledger.py prune`. recall их не видит.\n", encoding="utf-8")
        with arch.open("a", encoding="utf-8") as f:
            f.write("\n" + "\n".join(moved))
        print(f"унесено {len(ids)}: {', '.join(ids)} -> {arch}")
        return 0

    if args.cmd == "add":
        if len(args.evidence.strip()) < 8 or not re.search(r"\d", args.evidence):
            print("evidence обязан ссылаться на числа/сессии из digest "
                  "(пример: '9 сессий 01a1f85f,43eebe34 — 74 ошибки edit').",
                  file=sys.stderr)
            return 2
        if not args.check:
            print("Без --check запись не проверяема: добавь pattern=\"<regex>\" "
                  "по которому мерим эффект (или оставь запись как note-наблюдение "
                  "в отчёте).", file=sys.stderr)
            return 2
        if any(e["id"] == args.id for e in entries):
            print(f"id {args.id} уже есть в журнале.", file=sys.stderr)
            return 2
        near = [(e["id"], cue_sim(args.cue, e.get("cue", "")))
                for e in entries if _open(e) and e.get("id")]
        near = [(i, s) for i, s in near if s >= 0.5]
        if near:
            print("Внимание: открытый cue похож на "
                  + ", ".join(f"{i} ({round(s, 2)})" for i, s in near)
                  + " — если это та же форма, допили существующую запись, "
                    "а не заводи вторую. Запись заведена.", file=sys.stderr)
        append({
            "id": args.id,
            "date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
            "cue": args.cue,
            "component": args.component,
            "lesson": args.lesson,
            "evidence": args.evidence,
            "confidence": args.confidence,
            "check": (f'pattern="{args.check}"'
                      + (f" scope={args.scope}" if args.scope else "")
                      + f" window={args.window}d"),
            "verdict": "proposed",
        })
        print(f"записано: {args.id} -> {LEDGER}")
        return 0

    if args.cmd == "adopt":
        hit = [e for e in entries if e["id"] == args.id]
        if not hit:
            print(f"id {args.id} не найден.", file=sys.stderr)
            return 2
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        patch_fields(args.id, {"verdict": f"adopted {today}"})
        print(f"{args.id}: adopted {today}")
        return 0

    if args.cmd == "verdict":
        hit = [e for e in entries if e["id"] == args.id]
        if not hit:
            print(f"id {args.id} не найден.", file=sys.stderr)
            return 2
        hit[0]["verdict"] = args.verdict
        if args.note:
            hit[0]["note"] = args.note
        fields = {"verdict": args.verdict}
        if args.note:
            fields["note"] = args.note
        patch_fields(args.id, fields)
        print(f"{args.id}: {args.verdict}")
        return 0

    # check
    wanted = [e for e in entries if e.get("check") and (_day(e) or e.get("verdict", "").startswith("adopted"))]
    if args.id:
        wanted = [e for e in entries if e["id"] == args.id]
        if not wanted:
            print(f"id {args.id} не найден.", file=sys.stderr)
            return 2
    if not wanted:
        print("Нет записей с датой принятия и check-паттерном — мерить нечего.",
              file=sys.stderr)
        return 1

    filters = S.Filters()
    filters.since = S.parse_when(args.since)
    summaries = S.load_summaries(filters)
    results = [measure_change(e, summaries, args.window, args.ignore_model_shift)
               for e in wanted]

    if args.apply:
        for e, r in zip(wanted, results):
            if r.get("verdict_suggested") and e.get("verdict", "").startswith("adopted"):
                patch_fields(e["id"], {
                    "verdict": r["verdict_suggested"],
                    "note": (f"check {datetime.now(timezone.utc).strftime('%Y-%m-%d')}: "
                             + json.dumps({k: v for k, v in r.items() if k != "id"},
                                          ensure_ascii=False)),
                })

    if args.json:
        print(json.dumps(results, ensure_ascii=False, indent=1))
    else:
        for r in results:
            print(f"{r['id']}: {r.get('verdict_suggested', '?')}"
                  + (f" — {r['why']}" if r.get("why") else ""))
            if "before_sessions" in r:
                bps = r.get("before_per_session", "?")
                aps = r.get("after_per_session", "?")
                print(f"    до: {r['before_hits']} заходов в {r['before_sessions']} сессиях "
                      f"({bps}/сессию), "
                      f"после: {r['after_hits']} в {r['after_sessions']} "
                      f"({aps}/сессию)")
                if r.get("straddling_sessions"):
                    print(f"    {r['straddling_sessions']} сессий пересекли дату принятия — "
                          f"их записи разнесены по сторонам по времени")
                if r.get("control_per_session") and r.get("control_ratio") is not None:
                    cb, ca = r["control_per_session"]
                    print(f"    контроль (вне scope, те же окна): {cb}/сессию → {ca}/сессию, "
                          f"сдвиг x{r['control_ratio']}; относительный эффект правки "
                          f"x{r.get('relative_change', '?')}")
                elif r.get("control_per_session"):
                    print("    контроль: до правки паттерн в нём не встречался, "
                          "фоновый сдвиг не измерить")
                elif r.get("control_note"):
                    print(f"    контроль: {r['control_note']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
