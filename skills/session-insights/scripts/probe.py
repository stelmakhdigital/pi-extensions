#!/usr/bin/env python3
"""Прощупать кандидата до правки: прогнать его форму по уже записанным трассам.

В harness-цикле не хватает именно probe: между «нашли паттерн» и «замерили
частоту в будущих сессиях» ничего нет, поэтому черновик живёт proposed неделю,
а два черновика ранжируются на глаз. Здесь ответы те же, но из истории:

  --kind text  сколько раз паттерн встречался в сессиях (projected value черновика)
  --kind bash  на каких реальных командах сработал бы guard и сколько раз
               (ложные блокировки видно до внедрения, а не после жалобы)
  --kind edit  то же для аргументов edit/write (пути)

Проекция — это «что будет, если ничего не менять»: частота за окно, пересчитанная
на 30 дней, и число затронутых сессий. Считается по сырым jsonl, read-only.

  python3 probe.py --kind text --pattern "Could not find (the exact text|edit)"
  python3 probe.py --kind bash --pattern "rm -r" --scope pi-extensions
  python3 probe.py --kind edit --pattern "SKILL.md" --json
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from datetime import datetime, timezone

import sessions as S

TOOL_ARG = {"bash": "command", "edit": "path", "write": "path", "read": "path"}

_NUM_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}|0x[0-9a-f]+|\b\d+\b")


def sample(value: str) -> str:
    """Образец команды/пути для отчёта: id и числа сворачиваем, пути НЕ трогает.

    S.redact сворачивает ещё и пути — для сигнатуры ошибки это правильно, а здесь
    на образце надо видеть, что именно перехватил бы guard: «<path>» ничего не
    говорит о ложной блокировке.
    """
    return _NUM_RE.sub("<n>", re.sub(r"\s+", " ", value)).strip()[:120]


def tool_calls(path, tool: str) -> list[str]:
    """Аргументы вызовов `tool` (команды bash / пути edit) в порядке трассы."""
    key = TOOL_ARG[tool]
    out = []
    for rec in S.iter_records(path):
        if rec.get("type") != "message":
            continue
        m = rec.get("message") or {}
        if m.get("role") != "assistant":
            continue
        for c in m.get("content") or []:
            if isinstance(c, dict) and c.get("type") == "toolCall" and c.get("name") == tool:
                args = c.get("arguments") or {}
                v = args.get(key) if isinstance(args, dict) else None
                if isinstance(v, str) and v:
                    out.append(re.sub(r"\s+", " ", v).strip())
    return out


def probe(args) -> dict:
    rx = re.compile(args.pattern, re.IGNORECASE)
    filters = S.Filters.from_args(args)
    summaries = S.load_summaries(filters)
    window_days = None
    if filters.since:
        window_days = max(1, int((datetime.now(timezone.utc) - filters.since)
                                 .total_seconds() // 86400))

    out = {"kind": args.kind, "pattern": args.pattern, "scope": args.cwd,
           "sessions": 0, "hits": 0, "sessions_with_hits": 0,
           "window_days": window_days}
    samples: Counter = Counter()
    for s in summaries:
        out["sessions"] += 1
        if args.kind == "text":
            try:
                n = len(rx.findall(s.path.read_text(encoding="utf-8", errors="replace")))
            except OSError:
                n = 0
            matched = []
        else:
            tool = "bash" if args.kind == "bash" else "edit"
            vals = tool_calls(s.path, tool)
            matched = [v for v in vals if rx.search(v)]
            n = len(matched)
        if n:
            out["sessions_with_hits"] += 1
            out["hits"] += n
            for v in matched[:3]:
                samples[sample(v)] += 1
    out["per_session"] = round(out["hits"] / out["sessions"], 3) if out["sessions"] else 0.0
    if window_days:
        out["projected_per_30d"] = round(out["hits"] * 30.0 / window_days, 1)
    out["samples"] = [{"value": v, "count": c} for v, c in samples.most_common(args.top)]
    out["distinct"] = len(samples)
    return out


def render(p: dict) -> str:
    label = {"text": "попаданий паттерна", "bash": "команд, которые перехватил бы guard",
             "edit": "вызовов edit/write по пути"}[p["kind"]]
    out = [f"## Probe: `{p['pattern']}` ({p['kind']})", ""]
    out.append(f"- {label}: **{p['hits']}** в {p['sessions_with_hits']} из {p['sessions']} "
               f"сессий окна ({p['per_session']}/сессию)"
               + (f", проекция на 30 дней ≈ {p['projected_per_30d']}"
                  if p.get("projected_per_30d") is not None else ""))
    if p["kind"] in ("bash", "edit"):
        out.append(f"- различных вариантов: {p['distinct']} — среди них надо искать "
                   f"те, которые правку не требуют (ложная блокировка guard'а дороже, "
                   f"чем пропущенная)")
        for row in p["samples"]:
            out.append(f"    - {row['count']}x: `{row['value']}`")
        if not p["samples"]:
            out.append("- ни одного совпадения: guard нечего перехватывать, черновик "
                       "не нужен (или форма слишком узкая)")
    elif not p["hits"]:
        out.append("- ни одного совпадения за окно — черновику нечего чинить")
    return "\n".join(out)


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--kind", choices=["text", "bash", "edit"], default="text")
    p.add_argument("--pattern", required=True, help="regex по тексту / команде / пути")
    p.add_argument("--since", default="30d")
    p.add_argument("--until")
    p.add_argument("--started-since", metavar="WHEN",
                   help="окно по дате начала сессии (дата коммита), а не по активности")
    p.add_argument("--cwd", action="append", default=[], metavar="SUBSTR")
    p.add_argument("--min-cost", type=float)
    p.add_argument("--errors-only", action="store_true")
    p.add_argument("--all", action="store_true")
    p.add_argument("--top", type=int, default=10)
    p.add_argument("--json", action="store_true")
    args = p.parse_args()
    try:
        re.compile(args.pattern)
    except re.error as exc:
        print(f"битый regex: {exc}", file=sys.stderr)
        return 2
    r = probe(args)
    print(json.dumps(r, ensure_ascii=False, indent=1) if args.json else render(r))
    return 0


if __name__ == "__main__":
    sys.exit(main())
