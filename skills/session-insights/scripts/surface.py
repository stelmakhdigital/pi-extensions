#!/usr/bin/env python3
"""Вес always-on части harness (то, что лежит в контексте каждый ход).

Считает по файлам на диске (read-only):
  - глобальный AGENTS.md и AGENTS.md проектов из сессий;
  - name + description каждого SKILL.md (именно они инжектятся в список скиллов,
    тело скилла comes по запросу и сюда не входит);
  - размер тел скиллов — отдельно, как «потенциальная» стоимость вызова.

Зачем: правило в AGENTS.md и description скилла оплачиваются на КАЖДОМ ходе и
конкурируют с бюджетом ответа модели. Любая рекомендация «добавь текст» должна
называться в этих же единицах, а текст в обмен — вычтен.

Заодно меряет, открывался ли скилл за окно вообще (`read` на SKILL.md или
`/скилл`): вес без открытий — кандидат на удаление, а не на новое правило.

  python3 surface.py            # markdown
  python3 surface.py --json
  python3 surface.py --add 180  # что даст правило в 180 символов за 30 дней
  python3 surface.py --no-usage # не ходить по сессиям (быстро, без колонки открытий)
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

import sessions as S

# грубая конверсия символов в токены для смешанного ru/en текста
CHARS_PER_TOKEN = 3.2

SKILL_GLOBS = [
    "skills/**/SKILL.md",              # ~/.pi/agent/skills
    "git/**/skills/**/SKILL.md",       # скиллы из git-пакетов
]
# помимо agent-каталога скиллы живут в ~/.agents; список перекрывается
# (тесты ставят пустое значение, чтобы не зависеть от хоста)
_roots = os.environ.get("SESSION_INSIGHTS_SKILL_ROOTS")
EXTRA_SKILL_ROOTS = ([Path(x).expanduser() for x in _roots.split(os.pathsep) if x.strip()]
                     if _roots is not None else [Path("~/.agents").expanduser()])


def _frontmatter(text: str) -> dict:
    """name/description из YAML-шапки. Без yaml: нужны строки значения,
    включая блочные скаляры (`description: >-` + переносы), иначе реальный вес
    description мерится неверно (blk у orca/внешний пакет — 600+ символов)."""
    m = re.match(r"^---\n(.*?)\n(?:---|\.\.\.)", text, re.S)
    if not m:
        return {}
    lines = m.group(1).splitlines()
    out: dict[str, str] = {}
    i = 0
    while i < len(lines):
        km = re.match(r"^(name|description|disable-model-invocation):\s*(.*)$", lines[i])
        if not km:
            i += 1
            continue
        key, rest = km.group(1), km.group(2).strip()
        i += 1
        if rest[:1] in ("|", ">") or not rest:
            block = []
            while i < len(lines) and (not lines[i].strip() or lines[i][:1] in (" ", "\t")):
                block.append(lines[i].strip())
                i += 1
            out[key] = " ".join(b for b in block if b)
        else:
            out[key] = rest.strip("\"'")
    return out


# Формат инжекта проверен по dist/core/skills.js (pi 1.5.2):
#   <skill><name>..</name><description>..</description><location>..</location></skill>
# 97 символов разметки на скилл + 281 на шапку блока. Пустое description —
# скилл вообще не грузится; disable-model-invocation — не попадает в промпт.
SKILL_MARKUP = 97
SKILLS_HEADER = 281


def _pkg_dir(source: str) -> Path | None:
    """Каталог пакета на диске по source из settings.json.
    git-пакеты pi кладёт в <agentDir>/git/<host>/<owner>/<repo> (без ref),
    локальные — по абсолютному пути. npm-раскладку не угадываем: нет каталога —
    нет фильтров (неизвестный пакет не исключает ничего)."""
    s = source.strip()
    for pref in ("git:", "https://", "http://"):
        if s.startswith(pref):
            s = s[len(pref):]
            break
    else:
        if s.startswith("/"):
            return Path(s)
        return None  # npm и прочие — вне видимости скрипта
    s = s.split("@", 1)[0].rstrip("/")
    d = S.AGENT_DIR / "git" / s
    return d if d.is_dir() else None


def package_skill_excludes() -> tuple[set, set, set]:
    """(paths, globs, roots) из settings.json: пути/глобы, исключённые фильтрами
    `skills` (docs packages.md: `[]` — ничего, `-path`/`!glob` — исключить, `+path`
    — вернуть), и множество каталогов настроенных пакетов. Скин под `git/`,
    которого нет в settings.json, — сирота: pi его не грузит вообще. unknown/npm
    пакеты не резолвятся и ничего не исключают. Возвращает
    {(pkg_dir, rel_path), ...}, {(pkg_dir, glob), ...}, {pkg_dir, ...}."""
    f = S.AGENT_DIR / "settings.json"
    try:
        cfg = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set(), set(), set()
    paths: set = set()
    globs: set = set()
    roots: set = set()
    for pkg in cfg.get("packages", []):
        src = pkg if isinstance(pkg, str) else pkg.get("source", "")
        if not isinstance(src, str) or not src:
            continue
        root = _pkg_dir(src)
        if root is None:
            continue
        roots.add(root)
        filters = pkg.get("skills") if isinstance(pkg, dict) else None
        if isinstance(filters, list):
            if not filters:
                paths.add((root, "skills"))
                continue
            for pat in filters:
                if not isinstance(pat, str):
                    continue
                pat = pat.strip().lstrip("./")
                if pat.startswith("+"):
                    p = pat[1:].lstrip("./")
                    paths.discard((root, p))
                    globs.discard((root, p))
                elif pat.startswith("-"):
                    paths.add((root, pat[1:].lstrip("./")))
                elif pat.startswith("!"):
                    globs.add((root, pat[1:].lstrip("./")))
                # голый паттерн — сужение (включает только его); не наш случай:
                # считаем conservatively, что без него всё живое
    return paths, globs, roots


def _excluded(p: Path, excl_paths: set, excl_globs: set) -> bool:
    for (root, rel) in excl_paths:
        try:
            r = p.relative_to(root)
        except ValueError:
            continue
        rp = Path(rel)
        if r == rp or rp in r.parents:
            return True
    import fnmatch
    for (root, pat) in excl_globs:
        try:
            r = p.relative_to(root).as_posix()
        except ValueError:
            continue
        # glob фильтрует путь скилла (директорию), не файл SKILL.md
        if fnmatch.fnmatch(str(p.parent.relative_to(root)), pat) or fnmatch.fnmatch(r, pat):
            return True
    return False


def skill_entries() -> list[dict]:
    excl_paths, excl_globs, pkg_roots = package_skill_excludes()
    git_root = S.AGENT_DIR / "git"
    seen: dict[str, dict] = {}
    roots = [S.AGENT_DIR] + [r for r in EXTRA_SKILL_ROOTS if r.exists()]
    for root in roots:
        for glob in (SKILL_GLOBS if root == S.AGENT_DIR else ["skills/**/SKILL.md"]):
            for p in root.glob(glob):
                parts = set(p.parts)
                if "node_modules" in parts or ".openclaw" in parts:
                    continue  # чужие копии скиллов, pi их не грузит
                try:
                    body = p.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
                fm = _frontmatter(body)
                if not fm.get("description"):
                    continue  # без описания pi скилл не загружает
                if fm.get("disable-model-invocation", "").lower() in ("true", "yes", "1"):
                    continue  # в промпт не попадает, только /skill:name
                name = fm.get("name") or p.parent.name
                desc = fm["description"]
                always = (SKILL_MARKUP + len(name) + len(desc) + len(str(p)))
                # скилл под git/ вне настроенного пакета — сирота: pi его не грузит
                orphan = (git_root in p.parents) and not any(
                    str(p).startswith(str(r) + "/") or p == r for r in pkg_roots)
                seen[str(p)] = {
                    "name": name,
                    "path": str(p),
                    "description_chars": len(desc),
                    "always_on_chars": always,
                    "body_chars": len(body),
                    "excluded": orphan or _excluded(p, excl_paths, excl_globs),
                }
    # pi держит один скилл на имя (первый выигрывает), дубли — коллизия;
    # при коллизии неисключённая копия важнее исключённой (иначе фильтр в одном
    # пакете «съест» живую копию из другого)
    by_name: dict[str, dict] = {}
    collisions = 0
    for e in seen.values():
        old = by_name.get(e["name"])
        if old is not None:
            collisions += 1
            if old.get("excluded") and not e.get("excluded"):
                by_name[e["name"]] = e
            continue
        by_name[e["name"]] = e
    if by_name:
        by_name[next(iter(by_name))]["collisions"] = collisions
    return sorted(by_name.values(), key=lambda e: -e["always_on_chars"])


def agents_md_files(project_cwds: list[str] | None = None) -> list[dict]:
    out = []
    cands = [S.AGENT_DIR / "AGENTS.md", S.AGENT_DIR.parent / "AGENTS.md"]
    for cwd in (project_cwds or []):
        cands.append(Path(cwd) / "AGENTS.md")
    seen = set()
    for p in cands:
        if not p.is_file() or str(p) in seen:
            continue
        seen.add(str(p))
        text = p.read_text(encoding="utf-8", errors="replace")
        out.append({"path": str(p), "chars": len(text), "lines": text.count("\n") + 1})
    return sorted(out, key=lambda e: -e["chars"])


def skill_usage(since: str, started_since: str | None = None) -> tuple[dict, list]:
    """({имя: {auto, explicit, sessions}}, summaries). Сколько раз скилл реально
    открывали: два способа загрузки — авто (read на SKILL.md) и явный `/скилл`
    (инжект тела). Без этой колонки «что вычеркнуть» угадывается.
    """
    usage: dict[str, dict] = {}
    try:
        f = S.Filters(since=S.parse_when(since))
        if started_since:
            f.started_since = S.parse_when(started_since)
        summaries = S.load_summaries(f)
    except Exception:
        return {}, []

    def slot(key: str) -> dict:
        return usage.setdefault(key, {"auto": 0, "explicit": 0, "sessions": 0})

    for s in summaries:
        keys = set(s.skill_loads) | {name for name, _ in s.skill_injections}
        for name in s.skill_loads:
            slot(name)["auto"] += 1
        for name, _chars in s.skill_injections:
            slot(name)["explicit"] += 1
        for name in keys:
            slot(name)["sessions"] += 1
    return usage, summaries


def measure(project_cwds: list[str] | None = None, usage: dict | None = None,
            usage_sessions: int | None = None) -> dict:
    all_skills = skill_entries()
    excluded = [s for s in all_skills if s.get("excluded")]
    skills = [s for s in all_skills if not s.get("excluded")]
    amds = agents_md_files(project_cwds)
    skills_always = sum(s["always_on_chars"] for s in skills) + (SKILLS_HEADER if skills else 0)
    amds_chars = sum(a["chars"] for a in amds)
    total = skills_always + amds_chars
    never = []
    if usage is not None:
        for sk in skills:
            key = next((k for k in (sk["name"], Path(sk["path"]).parent.name)
                        if isinstance(usage.get(k), dict)), None)
            u = usage.get(key) or {}
            sk["loads"] = u.get("auto", 0) + u.get("explicit", 0)
            sk["loads_auto"] = u.get("auto", 0)
            sk["loads_explicit"] = u.get("explicit", 0)
            sk["sessions_with_load"] = u.get("sessions", 0)
            sk["chars_per_load"] = (round(sk["always_on_chars"] / sk["loads"], 1)
                                    if sk["loads"] else None)
        never = [sk for sk in skills if sk["loads"] == 0]
    return {
        "agents_md": amds,
        "skills": skills,
        "usage": None if usage is None else {
            "sessions_in_window": usage_sessions,
            "never_loaded": [s["name"] for s in never],
            "never_loaded_chars": sum(s["always_on_chars"] for s in never)},
        "totals": {
            "agents_md_chars": amds_chars,
            "skills_count": len(skills),
            "skills_on_disk_count": len(all_skills),
            "skills_excluded_count": len(excluded),
            "skills_excluded_chars": sum(s["always_on_chars"] for s in excluded),
            "skills_always_on_chars": skills_always,
            "skills_body_chars": sum(s["body_chars"] for s in skills),
            "always_on_chars": total,
            "always_on_tokens_est": int(total / CHARS_PER_TOKEN),
        },
    }


def render(m: dict, add_chars: int | None, window_sessions: int | None) -> str:
    t = m["totals"]
    usage = m.get("usage")
    out = ["## Вес always-on", ""]
    out.append(f"- AGENTS.md: {t['agents_md_chars']:,} символов ({len(m['agents_md'])} файл(ов))")
    excl = t["skills_count"] != t["skills_on_disk_count"]
    out.append(f"- скиллов: {t['skills_count']} загружено"
               + (f" ({t['skills_on_disk_count']} на диске, {t['skills_excluded_count']} исключено фильтрами -skills/! в settings.json"
                  f" — минус {t['skills_excluded_chars']:,} символов)" if excl else "")
               + f", их name+description+xml-обёртка в контексте всегда: "
                 f"{t['skills_always_on_chars']:,} символов")
    out.append(f"- ИТОГО always-on (реально загружаемое, не файлы на диске): ~{t['always_on_chars']:,} символов "
               f"(≈{t['always_on_tokens_est']:,} токенов на каждый ход; схемы тулз и системный промпт pi сюда не входят)")
    if usage:
        out.append(f"- открытий скиллов за окно ({usage['sessions_in_window']} сессий): "
                   f"авто = read на SKILL.md, явно = /скилл")
    out.append("")
    if usage:
        out.append("| скилл | description, символов | всегда в контексте | открыт за окно | символов на открытие |")
        out.append("|---|---|---|---|---|")
    else:
        out.append("| скилл | description, символов | всегда в контексте (с разметкой) |")
        out.append("|---|---|---|")
    for s in m["skills"][:15]:
        row = f"| {s['name']} | {s['description_chars']} | {s['always_on_chars']}"
        if usage:
            row += (f" | {s['loads']} (авто {s['loads_auto']}, явно {s['loads_explicit']})"
                    f" | {s['chars_per_load'] if s['chars_per_load'] else '—'} |")
        else:
            row += " |"
        out.append(row)
    out.append("")
    if usage and usage["never_loaded"]:
        out.append(f"- ни разу не открывались за окно: {', '.join(usage['never_loaded'])} "
                   f"— это {usage['never_loaded_chars']:,} символов, платимых каждый ход за "
                   f"то, что модель ни разу не открыла. Кандидаты на удаление/урезание "
                   f"description, а не на новые правила.")
    elif usage:
        out.append("- за окно каждый скилл открывался хотя бы раз — вычёркивать нечего")
    for a in m["agents_md"][:5]:
        out.append(f"- `{a['path']}`: {a['chars']:,} символов, {a['lines']} строк")
    if add_chars:
        per = int(add_chars / CHARS_PER_TOKEN)
        line = (f"\n- Правило в {add_chars} символов = ≈{per} токенов на каждый ход "
                f"каждой сессии (не только той, где оно нужно).")
        if window_sessions:
            line += (f" За окно это ≈{per * window_sessions} токенов «на ровном месте» — "
                     f"правило обязано окупить их иначе не пишем, а в обмен что-то вычёркиваем.")
        out.append(line)
    return "\n".join(out)


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--json", action="store_true")
    p.add_argument("--add", type=int, metavar="CHARS",
                   help="оценить marginal cost правила из CHARS символов")
    p.add_argument("--since", default="30d", help="окно для оценки частоты (default 30d)")
    p.add_argument("--started-since", metavar="WHEN",
                   help="окно по дате начала сессии (дата коммита), а не по активности")
    p.add_argument("--projects", action="store_true",
                   help="добавить AGENTS.md проектов, встреченных в сессиях")
    p.add_argument("--no-usage", action="store_true",
                   help="не ходить по сессиям ради открытий скиллов (быстрый режим)")
    args = p.parse_args()

    cwds = None
    window_sessions = None
    usage = None
    summaries = []
    if not args.no_usage:
        usage, summaries = skill_usage(args.since, args.started_since)
        window_sessions = len(summaries)
    if args.projects or (args.add and not summaries):
        try:
            summaries = summaries or S.load_summaries(S.Filters.from_args(type("A", (), {
                "since": args.since, "until": None, "started_since": args.started_since,
                "cwd": [], "min_cost": None,
                "errors_only": False, "all": False})()))
        except Exception:
            summaries = []
        window_sessions = len(summaries)
    if args.projects:
        cwds = sorted({s.cwd for s in summaries if s.cwd})

    m = measure(cwds, usage, len(summaries) if usage is not None else None)
    if args.json:
        m["add_estimate"] = (None if not args.add else {
            "chars": args.add,
            "tokens_per_turn": int(args.add / CHARS_PER_TOKEN),
            "sessions_in_window": window_sessions,
        })
        print(json.dumps(m, ensure_ascii=False, indent=1))
    else:
        print(render(m, args.add, window_sessions))
    return 0


if __name__ == "__main__":
    sys.exit(main())
