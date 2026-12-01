"""Частоты, ошибки и вес по отдельным тулзам.

insights.py отвечает на «что вообще происходило за окно», probe.py — «сколько
раз форма кандидата ударяет по истории». Между ними дыра: чтобы понять, стоит ли
тулза своих объявленных схем и чем она платит, приходится писать одноразовый
скрипт (в живой разбор это случилось четыре раза за одну сессию).

Здесь то, что одноразовый скрипт считал каждый раз:

  вызовы / сессии / ошибки / err% / средний и максимальный вывод / медиана и
  p90 длительности — по каждой тулзе за окно;
  классы ошибок (блокировка guard'а, ненулевой exit, битые аргументы схемы,
  выдуманное имя тулзы, обрезанный на лимите ответ модели);
  --edit-miss: что происходит с подсказкой на промахе oldText (приложена ли, про
  ту ли правку) и чем модель занимается следующим вызовом.

Окно. `--since` считает по последней активности сессии, поэтому в «сегодня»
попадают сессии, начатые на прошлой версии плагина, а месячная частота смешивает
разные сборки guard'ов. Для сравнений «до/после правки» есть `--started-since`:
дата начала сессии (обычно — дата коммита, который изменил поведение).

  python3 tools.py --since 1d
  python3 tools.py --started-since 2026-11-28 --cwd pi-extensions
  python3 tools.py --since 7d --edit-miss

Read-only. Вывод — markdown (или --json).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter

import sessions as S

MISS_RE = re.compile(r"Could not find (?:the exact text|edits\[(\d+)\])")
HINT_MARK = "edit-hint:"
INDEX_RE = re.compile(r"Could not find edits\[(\d+)\]")
DETOUR_RE = re.compile(r"sed -n|grep -n|awk .*NR|cat -A")


def classify(tool: str, text: str) -> str:
    """Один класс на ошибку — иначе «ошибки тулзы» складываются из несопоставимого."""
    t = text or ""
    if "Заблокировано bash-guard" in t:
        return "блок bash-guard"
    if "dir-guard" in t:
        return "блок dir-guard"
    if "injection-guard" in t:
        return "блок injection-guard"
    if "edit-fresh" in t:
        return "блок edit-fresh (не читан / протух)"
    if "Validation failed for tool" in t or "argumentsError" in t:
        return "битые аргументы (не та форма схемы)"
    if "not found" in t[:60]:
        return "выдуманное имя тулзы"
    if "hit the output token limit" in t:
        return "аргументы обрезаны лимитом ответа"
    if "exited with code" in t:
        return "ненулевой exit код"
    return "прочее"


def pct(sorted_vals: list, q: float) -> int:
    if not sorted_vals:
        return 0
    return sorted_vals[min(int(len(sorted_vals) * q), len(sorted_vals) - 1)]


def calls_and_results(path):
    """[(toolCallId, name, args)] в порядке трассы + {id: (текст, isError, ms)}."""
    order, results = [], {}
    for rec in S.iter_records(path):
        if rec.get("type") != "message":
            continue
        m = rec.get("message") or {}
        if m.get("role") == "assistant":
            for c in m.get("content") or []:
                if isinstance(c, dict) and c.get("type") == "toolCall":
                    order.append((c.get("id"), c.get("name") or "?", c.get("arguments") or {}))
        elif m.get("role") == "toolResult":
            results[m.get("toolCallId")] = (S._extract_text(m.get("content")),
                                            bool(m.get("isError")),
                                            m.get("durationMs") or 0)
    return order, results


def edit_miss_report(sessions) -> dict:
    """Подсказка на промахе oldText: приложена, про ту ли правку, и что было следом."""
    out = {"misses": 0, "hint": 0, "hint_wrong_edit": 0,
           "next_call": Counter(), "hint_lines": Counter()}
    for s in sessions:
        order, results = calls_and_results(S.Path(s.path))
        for i, (cid, name, args) in enumerate(order):
            res = results.get(cid)
            if not res or not res[1] or name != "edit":
                continue
            mm = MISS_RE.search(res[0])
            if not mm:
                continue
            out["misses"] += 1
            text, hint = res[0], HINT_MARK in res[0]
            idx = mm.group(1)
            out["hint_lines"]["хинт есть" if hint else "промах без хинта"] += 1
            if hint:
                out["hint"] += 1
                if idx:
                    edits = args.get("edits")
                    try:
                        named = re.sub(r"\s+", " ", str(edits[int(idx)]["oldText"])).strip()
                        frag = re.sub(r"\s+", " ", text.split(HINT_MARK, 1)[1]).lower()
                        words = [w.lower() for w in re.findall(r"\w{4,}", named)][:4]
                        if words and all(w in frag for w in words):
                            out["hint_wrong_edit"] += 1
                    except Exception:
                        pass
            nxt = order[i + 1:i + 4]
            same = [x for x in nxt if x[1] == "edit" and x[2].get("path") == args.get("path")]
            if nxt:
                n2, a2 = nxt[0][1], nxt[0][2]
                if n2 == "bash" and DETOUR_RE.search(a2.get("command") or ""):
                    out["next_call"]["sed -n / grep -n (обход за текстом)"] += 1
                elif n2 == "edit":
                    out["next_call"]["повторный edit сразу"] += 1
                elif n2 == "read":
                    out["next_call"]["read"] += 1
                else:
                    out["next_call"]["другое: " + str(n2)] += 1
            if same:
                lr = results.get(same[0][0])
                out["next_call"]["  ближайший edit того же файла: "
                                   + ("успешен" if lr and not lr[1] else "опять ошибка")] += 1
    out["next_call"] = dict(out["next_call"])
    out["hint_lines"] = dict(out["hint_lines"])
    return out


def collect(sessions) -> dict:
    per = {}
    classes = Counter()
    out_bytes = 0

    def slot(name):
        return per.setdefault(name, {"calls": 0, "errors": 0, "sessions": set(),
                                     "out": 0, "out_max": 0, "args": 0, "ms": []})

    for s in sessions:
        order, results = calls_and_results(S.Path(s.path))
        for cid, name, args in order:
            d = slot(name)
            d["calls"] += 1
            d["sessions"].add(s.short_id)
            d["args"] += len(json.dumps(args, ensure_ascii=False))
        for cid, (text, is_err, ms) in results.items():
            name = next((n for c, n, _ in order if c == cid), None)
            if name is None:
                continue
            d = slot(name)
            d["out"] += len(text)
            d["out_max"] = max(d["out_max"], len(text))
            d["ms"].append(ms)
            out_bytes += len(text)
            if is_err:
                d["errors"] += 1
                classes[f"{name}: {classify(name, text)}"] += 1

    table = {}
    for name, d in per.items():
        ms = sorted(d.pop("ms"))
        calls = d["calls"]
        d["err_pct"] = round(100.0 * d["errors"] / calls, 1)
        d["avg_out"] = d["out"] // calls
        d["avg_args"] = d["args"] // calls
        d["ms_median"], d["ms_p90"] = pct(ms, 0.5), pct(ms, 0.9)
        d["sessions"] = len(d["sessions"])
        d["out_total"] = d.pop("out")
        table[name] = d
    return {"tools": table, "error_classes": dict(classes), "out_bytes": out_bytes}


def table(rep: dict) -> list:
    """Таблица по тулзам; отдельная функция — один и тот же вид для
    родительских сессий и для детей (--with-subagents)."""
    o = ["| тулза | вызовов | сессий | ошибок | err% | avg вывод | max вывод | avg аргументов | медиана ms | p90 ms |",
         "|---|---|---|---|---|---|---|---|---|---|"]
    for name, t in sorted(rep["tools"].items(), key=lambda kv: -kv[1]["calls"]):
        o.append(f"| {name} | {t['calls']} | {t['sessions']} | {t['errors']} | {t['err_pct']} "
                 f"| {t['avg_out']:,} | {t['out_max']:,} | {t['avg_args']:,} "
                 f"| {t['ms_median']:,} | {t['ms_p90']:,} |")
    return o


def render(rep: dict, since: str, started_since: str | None, n: int, miss: dict | None) -> str:
    if started_since:
        window = f"`--started-since {started_since}` — по дате начала сессии"
        if since:
            window += f" и `--since {since}` — по последней активности"
    else:
        window = (f"`--since {since}` — по последней активности, то есть в окно "
                  "попадают и сессии, начатые на старом коде")
    o = ["## Тулзы за окно", "",
         f"- сессий: **{n}**, окно {window}",
         f"- вызовов: **{sum(t['calls'] for t in rep['tools'].values())}**, "
         f"ошибок: **{sum(t['errors'] for t in rep['tools'].values())}**, "
         f"байт тул-вывода: {rep['out_bytes']:,}", ""]
    o += table(rep)
    o.append("")
    if rep.get("subs"):
        sub = rep["subs"]
        o.append("### Субагенты")
        o.append(f"- сессий-детей: **{sub['sessions']}**, вызовов: "
                 f"**{sum(t['calls'] for t in sub['tools'].values())}**, ошибок: "
                 f"**{sum(t['errors'] for t in sub['tools'].values())}**, байт тул-вывода: "
                 f"{sub['out_bytes']:,}")
        o.append("")
        o += table(sub)
        o.append("")
    if rep["error_classes"]:
        o.append("### Классы ошибок")
        for k, v in sorted(rep["error_classes"].items(), key=lambda kv: -kv[1]):
            o.append(f"- {v}x {k}")
        o.append("")
    if miss:
        o.append("### Промах oldText (edit)")
        o.append(f"- промахов: {miss['misses']}, хинт приложен: {miss['hint']} "
                 f"(из них фрагментом попал не в ту правку: {miss['hint_wrong_edit']}), "
                 f"без хинта: {miss['hint_lines'].get('промах без хинта', 0)}")
        for k, v in sorted(miss["next_call"].items(), key=lambda kv: -kv[1]):
            o.append(f"- {v}x {k}")
    return "\n".join(o)


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--since", default=None, metavar="WHEN",
                   help="7d/2w/ISO, окно по последней активности (default 1d; "
                        "при одном --started-since окно только по дате начала)")
    p.add_argument("--started-since", metavar="WHEN",
                   help="отсечь сессии, начатые раньше даты (обычно дата коммита, "
                        "изменившего поведение). ISO без часового пояса читается "
                        "как UTC — метку из `git log` передавай с offset или "
                        "переводи в UTC, иначе окно сдвинется на разницу поясов")
    p.add_argument("--cwd", action="append", default=[], metavar="SUBSTR")
    p.add_argument("--all", action="store_true", help="включая автоматические сессии")
    p.add_argument("--with-subagents", action="store_true",
                   help="включая субагентские транскрипты (по умолчанию нет: у них свой бюджет)")
    p.add_argument("--edit-miss", action="store_true",
                   help="разбор подсказки на промахе oldText и следующего вызова")
    p.add_argument("--json", action="store_true")
    args = p.parse_args()

    # один --started-since означает «сравниваем сборки», а не «последние сутки»:
    # пересечение с окном активности срезает большую часть выборки сравнения
    if args.since is None and args.started_since is None:
        args.since = "1d"
    filters = S.Filters.from_args(args)
    loaded = [s for s in S.load_summaries(filters)
              if args.all or not s.is_automation]
    # дети — отдельная таблица: в общей они размывают частоты родителя
    subs = [s for s in loaded if s.is_subagent]
    sessions = [s for s in loaded if not s.is_subagent]
    if not sessions:
        print("Нет подходящих сессий.", file=sys.stderr)
        return 1

    rep = collect(sessions)
    if subs:
        rep["subs"] = collect(subs)
        rep["subs"]["sessions"] = len(subs)
    miss = edit_miss_report(sessions) if args.edit_miss else None
    if args.json:
        print(json.dumps({"sessions": len(sessions), "window": {"since": args.since,
                     "started_since": args.started_since}, "tools": rep["tools"],
                     "error_classes": rep["error_classes"], "out_bytes": rep["out_bytes"],
                     "subagents": rep.get("subs"), "edit_miss": miss},
                     ensure_ascii=False, indent=1))
    else:
        print(render(rep, args.since, args.started_since, len(sessions), miss))
    return 0


if __name__ == "__main__":
    sys.exit(main())
