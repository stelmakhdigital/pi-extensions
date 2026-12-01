#!/usr/bin/env python3
"""Digest pi-сессий для анализа harness и генерации рекомендаций.

Собирает cross-session метрики: стоимость (или токены, когда cost = 0), ошибки
инструментов с сигнатурами, ретраи, поправки пользователя, объёмы tool output и
повторяющиеся строки промптов, РАЗДЕЛЯЯ их на три корзины:

  noise  — вставленные логи/выводы (error, fatal, sqlstate, таймстемпы, hex):
           это следствие аварии, а не правило поведения; в AGENTS.md не идёт;
  rule   — короткая императивная строка пользователя («не пиши», «всегда ...»):
           кандидат в AGENTS.md или в guard;
  fact   — строка с конкретикой проекта (роль, хост, имя сервиса): кандидат в
           факты проекта (AGENTS.md репозитория), а не в глобальное правило.

Plus частотные токены проекта (роли, хосты, имена сервисов) — их и стоит
записывать как проверенные факты, а не пересказывать логи.

Вывод — markdown (по умолчанию) или --json. Read-only.

Примеры:
  python3 insights.py --since 30d
  python3 insights.py --since 60d --cwd pi-extensions
  python3 insights.py --errors-only --top 20
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import sys
from collections import Counter
from pathlib import Path

import sessions as S


STOPWORDS = set("""
a an and are as at be but by for from has have if in into is it its me my not of
on or so that the this to was were will with you your i we our us he she they
i'm it's don't can't won't
a al are as at be but by for from has have if in is it me my not of on so that
the this to was with you your i we our us
в во не и и ли или ни о об на по за от до у из как что это тот такой надо нужно
можешь сделай сделать сделай сделаем да нет не просто тоже еще вот тут там там
"""
                 .split())

_WORD_RE = re.compile(r"[a-zа-яё0-9_]{4,}")

# Вставленные логи и вывод команд = данные, а не instructions для harness.
LOG_RE = re.compile(
    r"\b(error|errors|fatal|warn(?:ing)?|exception|traceback|panic|sqlstate \d+|"
    r"failed to connect|status is pending|exit code \d+|refused|denied|unauthorized)\b"
    r"|\"level\"\s*:\s*\"(error|info|warn|debug)\""
    r"|^\s*[{\[]|^\s*\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}|^\s*\d{4}/\d{2}/\d{2}",
    re.IGNORECASE,
)
# Изменчивое: hex/uuid/ip/таймстемп/путь. Две и более метки = вставленный вывод.
VOLATILE_RE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}|0x[0-9a-f]+|\b\d{1,3}(\.\d{1,3}){3}\b|"
    r"\b\d{2}:\d{2}:\d{2}\b|(?:/\w[\w.\-]*){2,}",
    re.IGNORECASE,
)
# Вывод команд (go/git/docker/psql/k8s) — тоже данные, а не текст пользователя.
CMD_OUTPUT_RE = re.compile(
    r"^(?:go: |ok\s+\S+\s+\d|--- (?:FAIL|PASS)|=== (?:RUN|PAUSE|CONT)|FAIL\s\S+\s"
    r"|Initialized empty Git|Receiving objects|Resolving deltas|Cloning into|HEAD is now"
    r"|Running with |Using (?:Kubernetes|Docker|image )|Executing \"|=> => |Step \d+/"
    r"|\(no output\)|\$ |\(setsid\)|\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \S+\.go:\d+"
    r"|[\w./-]+\.go:\d+|\s*SELECT\s|\s*\|.*\|\s*$|^=> "
    r"|^\s*#\d+\s|\[no test files\]|^\s*\S+\s{2,}\||^\s*(?:✔|✓|✗)"
    r"|^(?:Attaching to|Container |Network |Volume |Checking out|Creating |Created |Pulling )"
    r"|ContainersNot\w+|Readiness probe failed|exited with code \d"
    r"|^on shared \S+, system ID:|^If this is a private repository|^\S+@\S+:\S*\$"
    r")",
    re.IGNORECASE,
)
# Колонки из 3+ пробелов — выравнивание вывода (go test, docker compose, kubectl get).
PADDING_RE = re.compile(r"\S\s{3,}\S")
# Императивная правка пользователя (только начало строки).
RULE_RE = re.compile(
    r"^(добавь|используй|проверь|всегда|никогда|помни|правило|делай|пиши|читай|"
    r"запускай|сначала|необходимо|нельзя|нужно|перед тем|если |смотри|не |не надо|"
    r"always|never|don't|do not|use |add |remember|rule:|prefer|check |run |must )",
    re.IGNORECASE,
)
# Конкретика проекта: snake_case идентификатор, домен/хост, k8s-имя, DSN.
TOKEN_RE = re.compile(
    r"\b[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+\b"
    r"|\b[a-z0-9][\w-]*(?:\.[\w-]+){2,}\b"
    r"|\b\w+@[a-z0-9.-]+:\d+\b",
    re.IGNORECASE,
)
MIN_SIGNAL_CHARS = 20

# Как читать имплицитные поправки из sessions.py.
IMPLICIT_LABEL = {
    "repeat": "повтор той же просьбы (агент не сделал)",
    "echo": "пользователь цитирует фрагмент ответа",
    "rework": "повторный вызов того же инструмента с теми же аргументами "
              "после реплики пользователя",
}

# Блокировки guard'ов и тексты правил, которые должны им соответствовать.
# Guard'ы pi-расширений помечают блокировку своим id (`edit-fresh:`, `dir-guard:`),
# слово guard в тексте не обязательно.
GUARD_SIG_RE = re.compile(
    r"заблокировано|blocked|\w+-guard\b|edit-fresh|injection-guard|text-guard",
    re.IGNORECASE)
# Служебные слова самих блокировок: они есть в каждой сигнатуре и ни о чём
# не говорят про форму ситуации.
GUARD_STOP = {"заблокировано", "blocked", "guard", "bash", "режим", "edit-fresh",
              "автономного", "автономном", "песочница", "песочницы",
              "интерактивно", "подтверди", "включи", "команда", "команду"}


def _stems(text: str) -> set:
    return {w for w in re.findall(r"[a-zа-я0-9_-]{5,}", (text or "").lower())
            if w not in GUARD_STOP}


def guard_rule_cross(error_sig: dict, summaries) -> list[dict]:
    """Пересечение «guard блокирует» и «такое же правило написано в AGENTS.md».

    Прозу модель может не дочитать, хук — нет. Если один и тот же запрет
    встречается И как блокировка, И как правило в тексте, а блокировки продолжаются
    — это не «надо ещё раз написать», а «текст не работает»: либо убрать его
    (он ничего не даёт), либо переносить форму в guard/скрипт. Если правила в
    тексте нет, а guard лупит — добавлять прозу бессмысленно, уже учит хук.
    """
    rules = []            # (путь, номер_строки, строка, стемы)
    paths = {S.AGENT_DIR / "AGENTS.md", S.AGENT_DIR.parent / "AGENTS.md"}
    paths |= {Path(cwd) / "AGENTS.md" for cwd in {s.cwd for s in summaries if s.cwd}}
    for p in paths:
        try:
            text = p.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for i, line in enumerate(text.splitlines(), 1):
            if len(line.strip()) < 12:
                continue
            stems = _stems(line)
            if stems:
                rules.append((str(p), i, re.sub(r"\s+", " ", line.strip())[:160], stems))
    rows = []
    for tool, sigs in error_sig.items():
        for sig, n in sigs.most_common(5):
            if not GUARD_SIG_RE.search(sig):
                continue
            k = _stems(sig)
            best = None
            for path, ln, line, stems in rules:
                shared = k & stems
                if len(shared) >= 2 and (best is None or len(shared) > best["shared"]):
                    best = {"path": path, "line": ln, "text": line, "shared": len(shared),
                            "words": sorted(shared)[:6]}
            rows.append({"tool": tool, "sig": sig[:120], "count": n,
                         "rule": best})
    return sorted(rows, key=lambda r: -r["count"])



def normalize_line(line: str) -> str:
    return re.sub(r"\s+", " ", line.strip()).lower()


def classify(line: str) -> str:
    """noise | rule | fact | other — по первой же подействовавшей проверке."""
    if len(line) < MIN_SIGNAL_CHARS:
        return "other"
    if len(line) > 300 or LOG_RE.search(line) or CMD_OUTPUT_RE.match(line) \
            or len(VOLATILE_RE.findall(line)) >= 2:
        return "noise"
    # выравнивание вывода без кириллицы — почти всегда вывод, а не правка
    if PADDING_RE.search(line) and not re.search(r"[а-яё]", line, re.IGNORECASE):
        return "noise"
    if RULE_RE.match(line):
        return "rule"
    if TOKEN_RE.search(line):
        return "fact"
    return "other"


def prompt_lines(s) -> list[str]:
    out = []
    for text in s.user_texts:
        for line in text.splitlines():
            line = line.strip()
            if line and re.search(r"[\wа-яё]", line):
                out.append(line)
    return out


def _signal_rows(counter: Counter, samples: dict, limit: int, min_count: int = 2) -> list[dict]:
    rows = []
    for key, n in counter.most_common(limit * 3):
        if n < min_count:
            break
        rows.append({
            "line": samples.get(key, key)[:200],
            "count": n,
            "projects": sorted(samples.setdefault(f"{key}:projects", set())),
        })
        if len(rows) >= limit:
            break
    return rows


def build_digest(summaries, args) -> dict:
    total_cost = sum(s.cost_total for s in summaries)
    total_cache_w = sum(s.cost_cache_write for s in summaries)
    total_tokens = sum(s.tok_input + s.tok_output for s in summaries)
    per_session_tokens = sorted(s.tok_input + s.tok_output for s in summaries)

    errors_by_tool: Counter = Counter()
    error_sessions: dict[str, set] = {}
    error_sig: dict[str, Counter] = {}
    retries_total = 0
    corrections_total = 0
    correction_lines: Counter = Counter()
    correction_projects: dict[str, set] = {}
    implicit_total = 0
    implicit_lines: dict[str, Counter] = {}
    implicit_sessions: dict[str, set] = {}
    max_tool_output: dict[str, int] = {}
    compactions = 0
    models: set = set()
    inj_count: Counter = Counter()
    inj_chars: Counter = Counter()
    for s in summaries:
        for name, chars in s.skill_injections:
            inj_count[name] += 1
            inj_chars[name] += chars
        errors_by_tool.update(s.errors_by_tool)
        for t, n in s.errors_by_tool.items():
            error_sessions.setdefault(t, set()).add(s.short_id)
            sig = error_sig.setdefault(t, Counter())
            for signature, c in (s.error_sig_by_tool.get(t) or {}).items():
                sig[signature] += c
        retries_total += s.retries
        compactions += s.compaction_count
        models |= s.models
        for line in s.corrections:
            corrections_total += 1
            k = normalize_line(line)
            correction_lines[k] += 1
            correction_projects.setdefault(k, set()).add((s.cwd or "?").rsplit("/", 1)[-1])
        for kind, line in s.implicit_corrections:
            implicit_total += 1
            k = normalize_line(line)
            implicit_lines.setdefault(kind, Counter())[k] += 1
            implicit_sessions.setdefault(kind, set()).add(s.short_id)
        for t, ln in s.tool_output_max.items():
            max_tool_output[t] = max(max_tool_output.get(t, 0), ln)

    # Повторяющиеся строки промптов: три корзины + отдельные сессии-проекты.
    buckets: dict[str, Counter] = {"rule": Counter(), "fact": Counter(), "noise": Counter()}
    samples: dict = {}
    tokens: Counter = Counter()
    token_projects: dict[str, set] = {}
    for s in summaries:
        project = (s.cwd or "?").rsplit("/", 1)[-1]
        for line in prompt_lines(s):
            kind = classify(line)
            if kind == "other":
                continue
            key = S.redact(line, 160)
            buckets[kind][key] += 1
            proj_set = samples.setdefault(f"{key}:projects", set())
            proj_set.add(project)
            samples.setdefault(key, line.strip())
            if kind in ("fact", "noise"):
                for tok in TOKEN_RE.findall(line):
                    tok = tok.lower()
                    if len(tok) < 6 or tok in STOPWORDS:
                        continue
                    tokens[tok] += 1
                    token_projects.setdefault(tok, set()).add(project)

    # Топ сессий: когда провайдер не отдаёт цены (cost == 0), сортировка по
    # стоимости вырождается в произвольную — падаем на токены.
    sort_by_cost = total_cost > 0
    sessions_rows = []
    for s in summaries:
        sessions_rows.append({
            "id": s.short_id,
            "started": S.fmt_ts(s.started_at),
            "cwd": (s.cwd or "?").rsplit("/", 1)[-1] or s.cwd,
            "messages": s.message_count,
            "calls": s.tool_call_count,
            "errors": s.error_count,
            "retries": s.retries,
            "corrections": s.correction_count,
            "compactions": s.compaction_count,
            "cost": s.cost_total,
            "tokens": s.tok_input + s.tok_output,
            "cacheW": s.cost_cache_write,
        })
    sessions_rows.sort(key=lambda r: (r["cost"] if sort_by_cost else r["tokens"]), reverse=True)

    by_project: dict[str, dict] = {}
    for r in sessions_rows:
        p = by_project.setdefault(r["cwd"], {"project": r["cwd"], "sessions": 0,
                                             "tokens": 0, "errors": 0, "retries": 0,
                                             "corrections": 0})
        p["sessions"] += 1
        p["tokens"] += r["tokens"]
        p["errors"] += r["errors"]
        p["retries"] += r["retries"]
    for s in summaries:
        pr = (s.cwd or "?").rsplit("/", 1)[-1]
        if pr in by_project:
            by_project[pr]["corrections"] += s.correction_count

    # Первое расхождение. Ошибка на 5-м ходу стоит дороже той же на 300-м: весь
    # последующий контекст построен на ней, и её уже не «допроверить». Считаем
    # позицию ошибки относительно длины сессии, а не только число ошибок.
    diverge = []
    early = 0
    for s in summaries:
        if s.first_error_turn and s.assistant_count:
            pos = s.first_error_turn / s.assistant_count
            diverge.append(pos)
            if pos <= 0.2:
                early += 1
    # Давление контекста. Вес always-on сам по себе ничего не значит: 3k токенов
    # — это трагедия в ходе с 20k контекста и шум в ходе со 180k. harness2
    # считает самым дорогим провалом прогон, который reasoning'ом выбрал бюджет и
    # ничего не выдал; у нас это последний ход с большим ответом и без tool call.
    ctx_all = [n for s in summaries for n in s.ctx_turns if n]
    pressure = {"turns": len(ctx_all)}
    if ctx_all:
        ctx_all.sort()
        q = lambda f: ctx_all[min(len(ctx_all) - 1, int(len(ctx_all) * f))]
        pressure["median_ctx"] = q(0.5)
        pressure["p95_ctx"] = q(0.95)
        pressure["max_ctx"] = ctx_all[-1]
        pressure["turns_over_100k"] = sum(1 for n in ctx_all if n > 100_000)
        pressure["turns_over_200k"] = sum(1 for n in ctx_all if n > 200_000)
        try:
            import surface as U
            always_tokens = U.measure()["totals"]["always_on_chars"] / U.CHARS_PER_TOKEN
            pressure["always_on_tokens"] = round(always_tokens)
            pressure["always_on_share_of_median"] = round(always_tokens / max(1, q(0.5)), 4)
        except Exception:
            pass
    burnt = [s for s in summaries
             if s.last_turn_out >= 1500 and s.last_turn_calls == 0]
    pressure["budget_burn_sessions"] = len(burnt)
    pressure["budget_burn_ids"] = [s.short_id for s in burnt][:10]

    divergence = {
        "sessions_with_error": len(diverge),
        "median_first_error_pos": (round(statistics.median(diverge), 2) if diverge else None),
        "early": early,
        "note": ("доля сессий, где первая ошибка инструмента случилась в первых 20% "
                 "ходов: там правка (guard/скрипт) окупается дороже всего"),
    }

    # Стоимость переоткрытия: файл, который в каждой сессии читают целиком, —
    # это не «правило читай внимательнее», а не записанный факт: каждая сессия
    # заново платит за discovery одного и того же. Кандидат в AGENTS.md проекта
    # (сам факт, а не процедуру его поиска) или в скрипт.
    home = str(Path.home())
    reread_sessions: Counter = Counter()
    reread_hits: Counter = Counter()
    reread_projects: dict[str, set] = {}
    for s in summaries:
        project = (s.cwd or "?").rsplit("/", 1)[-1]
        for path in set(s.full_reads):
            if "/node_modules/" in path or "/.git/" in path or path.endswith("/SKILL.md"):
                continue
            shown = path.replace(home, "~", 1) if path.startswith(home) else path
            reread_sessions[shown] += 1
            reread_hits[shown] += s.full_reads.count(path)
            reread_projects.setdefault(shown, set()).add(project)
    reread = [{"path": p, "sessions": n, "reads": reread_hits[p],
               "projects": sorted(reread_projects[p])[:3]}
              for p, n in reread_sessions.most_common(20) if n >= args.min_reread]

    word_counter: Counter = Counter()
    for s in summaries:
        for line in prompt_lines(s):
            for w in _WORD_RE.findall(line.lower()):
                if w not in STOPWORDS:
                    word_counter[w] += 1

    return {
        "window": {"since": str(args.since or "all"), "until": str(args.until or "now")},
        "totals": {
            "sessions": len(summaries),
            "cost": total_cost,
            "cost_is_proxy": not sort_by_cost,
            "cache_write": total_cache_w,
            "tokens": total_tokens,
            "median_tokens_per_session": per_session_tokens[len(per_session_tokens) // 2] if per_session_tokens else 0,
            "models": sorted(models),
            "compactions": compactions,
            "retries": retries_total,
            "corrections": corrections_total,
            "corrections_implicit": implicit_total,
            "skill_injections": sum(inj_count.values()),
            "skill_injection_chars": sum(inj_chars.values()),
            "representative": len(summaries) >= 10,
        },
        "sort": "cost" if sort_by_cost else "tokens",
        "re_read": reread,
        "guard_vs_prose": guard_rule_cross(error_sig, summaries),
        "context_pressure": pressure,
        "first_divergence": divergence,
        "sessions_top": sessions_rows[: args.top],
        "tool_errors": {
            "by_tool": dict(errors_by_tool.most_common(15)),
            "sessions_affected": {t: len(ids) for t, ids in error_sessions.items()},
            "signatures": {
                t: [{"sig": sig, "count": n} for sig, n in sig.most_common(5)]
                for t, sig in sorted(error_sig.items(),
                                     key=lambda kv: -sum(kv[1].values()))[:8]
            },
        },
        "max_tool_output_chars": dict(
            sorted(max_tool_output.items(), key=lambda kv: -kv[1])[:15]),
        "corrections": [{"line": k, "count": n,
                         "projects": sorted(correction_projects.get(k, set()))[:5]}
                        for k, n in correction_lines.most_common(12)],
        "implicit_corrections": {
            kind: {"count": sum(cnt.values()), "sessions": len(implicit_sessions[kind]),
                   "lines": [{"line": l, "count": n} for l, n in cnt.most_common(5)]}
            for kind, cnt in sorted(implicit_lines.items(),
                                    key=lambda kv: -sum(kv[1].values()))
        },
        "skill_injections": [
            {"skill": n, "count": inj_count[n], "chars": inj_chars[n]}
            for n in sorted(inj_count, key=lambda k: -inj_chars[k])[:10]
        ],
        "signals": {
            kind: _signal_rows(buckets[kind], samples, 12)
            for kind in ("rule", "fact", "noise")
        },
        "project_tokens": [
            {"token": t, "count": n, "projects": sorted(token_projects.get(t, set()))[:5]}
            for t, n in tokens.most_common(25) if n >= 3
        ],
        "by_project": sorted(by_project.values(),
                             key=lambda p: -(p["errors"] + p["retries"] + p["corrections"]))[:12],
        "prompt_keywords": dict(word_counter.most_common(40)),
    }


def render_markdown(d: dict) -> str:
    out: list[str] = []
    t = d["totals"]
    out.append("# Session Insights — digest")
    out.append("")
    out.append(f"- Период: {d['window']['since']} → {d['window']['until']}")
    skip = t.get("automation_skipped")
    if skip:
        out.append(f"- Автоматических сессий пропущено: {skip}")
    cost_line = (f"стоимость: **{S.fmt_money(t['cost'])}** (cacheWrite {S.fmt_money(t['cache_write'])})"
                 if not t["cost_is_proxy"] else
                 "стоимость: **$0.00** — провайдер не отдаёт цены, сортировка по токенам")
    out.append(f"- Сессий: **{t['sessions']}**, {cost_line}, "
               f"токенов: {t['tokens']:,}, медиана на сессию: {t['median_tokens_per_session']:,}")
    out.append(f"- Ретраев: **{t['retries']}**, поправок пользователя: **{t['corrections']}**"
               f" (явных) + **{t.get('corrections_implicit', 0)}** имплицитных, "
               f"компактаций: {t['compactions']}, инжектов тел скиллов: {t['skill_injections']} "
               f"({t['skill_injection_chars']:,} символов)")
    out.append(f"- Модели: {', '.join(t['models']) or '?'}")
    if not t["representative"]:
        out.append("")
        out.append(f"- Выборка маленькая ({t['sessions']} сессий): выводы только как "
                   f"`confounded`, черновики не писать")
    out.append("")

    out.append(f"## Топ сессий (сортировка: {d['sort']})")
    out.append("")
    out.append("| id | дата | проект | msg | calls | err | retr | corr | compact | cost | tokens |")
    out.append("|---|---|---|---|---|---|---|---|---|---|---|")
    corr_by_id = {r["id"]: r["corrections"] for r in d["sessions_top"]}
    for r in d["sessions_top"]:
        out.append(f"| {r['id']} | {r['started']} | {r['cwd']} | {r['messages']} "
                   f"| {r['calls']} | {r['errors']} | {r['retries']} | {corr_by_id.get(r['id'], '')} "
                   f"| {r['compactions']} | {S.fmt_money(r['cost'])} | {r['tokens']:,} |")
    out.append("")

    out.append("## По проектам")
    out.append("")
    out.append("| проект | сессий | токены | ошибки | ретраи | поправки |")
    out.append("|---|---|---|---|---|---|")
    for p in d["by_project"]:
        out.append(f"| {p['project']} | {p['sessions']} | {p['tokens']:,} "
                   f"| {p['errors']} | {p['retries']} | {p['corrections']} |")
    out.append("")

    gv = d["guard_vs_prose"]
    out.append("## Guard против текста (правил в AGENTS.md, а блокировки идут)")
    if gv:
        for r in gv:
            if r["rule"]:
                out.append(f"- {r['count']}x `{r['tool']}`: {r['sig'][:100]}")
                out.append(f"    - правило УЖЕ написано: `{r['rule']['path']}:{r['rule']['line']}` — "
                           f"«{r['rule']['text']}» (совпало слов: {r['rule']['shared']})")
                out.append("    - значит проза не работает: её надо убирать (она ничего не даёт) "
                           "или переносить форму в guard/скрипт, а не дописывать второй раз")
            else:
                out.append(f"- {r['count']}x `{r['tool']}`: {r['sig'][:100]}")
                out.append("    - в AGENTS.md этого нет — и не надо: блокировку уже учит хук, "
                           "правило в тексте только займёт место")
    else:
        out.append("- блокировок guard'ов за окно не было")
    out.append("")

    cp = d["context_pressure"]
    out.append("## Давление контекста (против чего платится always-on)")
    if cp.get("turns"):
        share = cp.get("always_on_share_of_median")
        out.append(f"- ходов модели: {cp['turns']:,}; размер контекста хода: медиана "
                   f"{cp['median_ctx']:,}, p95 {cp['p95_ctx']:,}, макс {cp['max_ctx']:,} токенов"
                   + (f" — всегда включённый текст (~{cp['always_on_tokens']:,} токенов) "
                      f"съедает {share * 100:.1f}% медианного хода"
                      if share else ""))
        out.append(f"- ходов с контекстом >100k: {cp['turns_over_100k']:,}, "
                   f">200k: {cp['turns_over_200k']:,} — чем больше ход, тем дешевле на нём "
                   f"любое правило и тем дороже молчание guard'а")
        out.append(f"- «съел бюджет» (последний ход: ответ >=1500 токенов без единого "
                   f"tool call): {cp['budget_burn_sessions']} сессий "
                   f"({', '.join(cp['budget_burn_ids']) or '—'}) — там текст в промпте "
                   f"только отнимает место, правка нужна в другую сторону")
    else:
        out.append("- usage в сессиях не заполнен — мерить нечего")
    out.append("")

    fd = d["first_divergence"]
    out.append("## Первое расхождение")
    if fd["sessions_with_error"]:
        out.append(f"- первая ошибка инструмента — в {fd['sessions_with_error']} сессиях окна, "
                   f"медианная позиция: {int(fd['median_first_error_pos'] * 100)}% пути сессии")
        out.append(f"- ранние аварии (в первых 20% ходов): **{fd['early']}** — "
                   f"кандидаты в guard/скрипт в первую очередь: весь следующий "
                   f"контекст построен на этой ошибке")
    else:
        out.append("- в окнах нет сессий с ошибкой инструмента")
    out.append("")

    te = d["tool_errors"]
    out.append("## Ошибки инструментов")
    out.append(f"- Всего ретраев (вызов сразу после ошибки того же инструмента): **{t['retries']}**")
    if te["by_tool"]:
        for tool, n in te["by_tool"].items():
            out.append(f"- `{tool}`: {n} ошибок в {te['sessions_affected'].get(tool, 0)} сессиях")
            for row in te["signatures"].get(tool, []):
                out.append(f"    - {row['count']}x: {row['sig'][:120]}")
    else:
        out.append("- Ошибок нет")
    out.append("")

    cr = d["corrections"]
    imp = d.get("implicit_corrections") or {}
    out.append("## Поправки пользователя (ближайшее к «поведение разошлось»)")
    if cr:
        for row in cr:
            out.append(f"- {row['count']}x: {row['line']} ({', '.join(row['projects'])})")
    else:
        out.append("- Не найдено (маркеры: «нет,», «не надо», «я же просил», don't, stop, again)")
    if imp:
        out.append("")
        out.append("Имплицитные — человек не сказал «нет», но поведение не то "
                   "(люди так молчат чаще, чем пишут «нет»):")
        for kind, block in imp.items():
            out.append(f"- {IMPLICIT_LABEL.get(kind, kind)}: **{block['count']}** "
                       f"в {block['sessions']} сессиях")
            for row in block["lines"][:3]:
                out.append(f"    - {row['count']}x: {row['line'][:150]}")
    elif cr:
        out.append("- Имплицитных (повтор просьбы / цитата ответа / повторный вызов того же "
                   "инструмента после реплики) — 0")
    out.append("")

    out.append("## Максимальный размер tool output (символы)")
    for tool, ln in d["max_tool_output_chars"].items():
        out.append(f"- `{tool}`: {ln:,}")
    out.append("")

    si = d["skill_injections"]
    out.append("## Инжекты тел скиллов (пи разворачивает /скилл в user-сообщение целиком)")
    if si:
        for row in si:
            out.append(f"- `{row['skill']}`: {row['count']}x, {row['chars']:,} символов "
                       f"(≈{row['chars'] // 4:,} токенов в контексте на каждый вызов)")
        out.append("- Тело скилла платится целиком на каждый вызов: если вызовов много, а нужен")
        out.append("  только раздел — разрезать скилл или вынести разделы в отдельные файлы.")
    else:
        out.append("- Нет")
    out.append("")

    sig = d["signals"]
    out.append("## Правила из промптов (кандидаты в AGENTS.md / guard)")
    if sig["rule"]:
        for row in sig["rule"]:
            out.append(f"- {row['count']}x: {row['line']} ({', '.join(row['projects'])})")
    else:
        out.append("- Нет")
    out.append("")

    out.append("## Факты проекта (кандидаты в AGENTS.md репозитория, не в глобальное правило)")
    if sig["fact"]:
        for row in sig["fact"]:
            out.append(f"- {row['count']}x: {row['line']} ({', '.join(row['projects'])})")
    else:
        out.append("- Нет")
    out.append("")

    out.append("## Шум: вставленные логи (НЕ кандидаты в правила)")
    if sig["noise"]:
        for row in sig["noise"][:8]:
            out.append(f"- {row['count']}x: {row['line'][:140]} ({', '.join(row['projects'])})")
        out.append("- Это вывод команд и логи аварий. Как правило в AGENTS.md бесполезно,")
        out.append("  как повтор одной аварии — сигнал, что не хватает инструмента/скилла.")
    else:
        out.append("- Нет")
    out.append("")

    out.append("## Переоткрытие (за что каждая сессия платит заново)")
    if d["re_read"]:
        for r in d["re_read"][:12]:
            out.append(f"- {r['path']} — целиком в {r['sessions']} сессиях "
                       f"({r['reads']} чтений, {', '.join(r['projects'])})")
        out.append("- Кандидат не в «читай внимательнее», а в записанный факт проекта "
                   "(или в скрипт, который отдаёт это за один вызов): файл, который "
                   "каждая сессия перечитывает с нуля, уже оплачен много раз.")
    else:
        out.append("- нет файлов, перечитываемых целиком в нескольких сессиях")
    out.append("")

    out.append("## Токены проекта (что именно стоит записать фактом)")
    if d["project_tokens"]:
        out.append(", ".join(f"`{r['token']}` ({r['count']})" for r in d["project_tokens"][:25]))
        out.append("- Записывать проверенной формулировкой («в этом репо роль X = Y»),")
        out.append("  с id сессий, где факт наблюдался; угаданный факт хуже отсутствия.")
    else:
        out.append("- Нет")
    out.append("")

    out.append("## Частые слова в промптах (кандидаты в темы)")
    kw = d["prompt_keywords"]
    out.append(", ".join(f"{w} ({n})" for w, n in list(kw.items())[:30]))
    out.append("")
    return "\n".join(out)


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--since", default="30d", metavar="WHEN",
                   help="7d/2w/ISO-дата (default 30d)")
    p.add_argument("--until", metavar="WHEN")
    p.add_argument("--started-since", metavar="WHEN",
                   help="отсечь сессии, начатые раньше даты (обычно дата коммита, "
                        "изменившего поведение): --since считает по последней "
                        "активности и смешивает сборки плагина")
    p.add_argument("--cwd", action="append", default=[], metavar="SUBSTR",
                   help="Подстрока в cwd, повторяемо")
    p.add_argument("--min-cost", type=float, metavar="USD")
    p.add_argument("--errors-only", action="store_true")
    p.add_argument("--all", action="store_true", dest="all",
                   help="Включать автоматические сессии (OM-извлечения и т.п.)")
    p.add_argument("--top", type=int, default=15, help="Сколько строк сессий в топ (default 15)")
    p.add_argument("--min-reread", type=int, default=3, metavar="N",
                   help="в раздел переоткрытия: файл прочитан целиком минимум в N сессиях")
    p.add_argument("--json", action="store_true", help="JSON вместо markdown")
    args = p.parse_args()

    filters = S.Filters.from_args(args)
    # автоматические сессии снимаем здесь, а не фильтром: иначе `skipped` всегда
    # ноль, и digest не знает, сколько автоматических сессий убрали из окна.
    # --all = «вместе с автоматическими», а не «только автоматические»
    filters.include_automation = True
    all_summaries = S.load_summaries(filters)
    summaries = all_summaries if args.all else \
        [s for s in all_summaries if not s.is_automation]
    skipped = len(all_summaries) - len(summaries)
    if not summaries:
        print("Нет подходящих сессий.", file=sys.stderr)
        return 1
    digest = build_digest(summaries, args)
    if not args.all:
        digest["totals"]["automation_skipped"] = skipped
    if args.json:
        print(json.dumps(digest, ensure_ascii=False, indent=1))
    else:
        print(render_markdown(digest))
    return 0


if __name__ == "__main__":
    sys.exit(main())
