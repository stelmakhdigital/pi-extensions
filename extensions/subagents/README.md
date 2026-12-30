# subagents

Асинхронное управление подагентами: спавн в панель tmux или headless-процесс,
live-статус в виджете, автоматический возврат результата в основную сессию
(steer-сообщение), resume, interrupt и kill.

Расширение полностью неблокирующее: `spawn_agent` возвращает управление сразу,
подагент работает автономно, а результат приходит в основную сессию
самостоятельно (новым ходом) — опрашивать статус не нужно.

## Требования

- tmux 3.x — **опционален**: внутри tmux дети получают видимую панель (можно
  смотреть и перехватывать), вне tmux — headless-процесс с логом (`surface: auto`).
- Внутри tmux рекомендуется `set -g extended-keys on` + `set -g extended-keys-format csi-u`.
- Переезд в tmux (`tmux.handoff: ask|auto`) — opt-in: раньше это было
  требованием, теперь удобство наблюдаемости.

## Установка

Часть пакета pi-extensions (целиком или фильтром):

```json
{
	"packages": [
		{
			"source": "git:github.com/stelmakhdigital/pi-extensions@master",
			"extensions": ["extensions/subagents/*"]
		}
	]
}
```

После установки — `/reload` (или перезапуск pi).

## Инструменты

| Инструмент | Назначение |
|---|---|
| `spawn_agent` | Спавн подагента (async, мгновенный возврат): панель tmux или headless-процесс |
| `agents_list` | Определения агентов (`.pi/agents/*.md` + `~/.pi/agent/agents/*.md` + bundled) |
| `interrupt_agent` | Отмена текущего хода (Escape / SIGINT); сессия остаётся живой |
| `kill_agent` | Жёсткая остановка (закрытие панели / SIGTERM); результат — error-карточка |
| `resume_agent` | Продолжить сессию подагента (по файлу .jsonl), опционально с сообщением |

Параметры `spawn_agent`: `task` (обяз.), `name`, `agent` (definition), `fork`
(полный контекст диалога), `interactive`, `model`, `thinking`, `systemPrompt`,
`skills` (через запятую), `tools` (allowlist), `cwd`, `worktree`.

`worktree: true` — ребёнок работает не в общем дереве, а в отдельном
`git worktree add -b subagent/<имя>-<id>` (каталог `<repo>.worktrees/` рядом с
репозиторием). Параллельные имплементоры не конфликтуют правками; путь и ветка
в карточке результата — review и merge на стороне человека
(`git -C <worktree> diff`). Worktree после завершения НЕ удаляется.

Параллельный спавн — обычный вызов несколько `spawn_agent`; все панели работают
конкурентно, результаты приносят независимо.

В дочерней сессии доступны свои инструменты `agent_done` (явное завершение;
опциональный аргумент `summary` — итоговый отчёт, доезжающий родителю дословно
и важнее последнего сообщения) и `agent_ping` (вопрос родителю; родитель
отвечает через `resume_agent`).
По умолчанию рекурсивный спавн исключён (родительские инструменты в детях не
регистрируются); опционально — `spawning: true` в определении агента: такому
агенту родительские инструменты доступны, и он может спавнить собственных
субагентов (их результаты приходят в сессию этого агента, а не в корневую).

## Общий супервизор для других пакетов

`extensions/subagents/supervisor.ts` exports `createSubagentSupervisor` — программный API без slash commands. Он объединяет lifecycle и inventory для `rpc`, persistent `tmux` и one-shot `headless` transports. `pi-commander` uses this API through its `pi-extensions` dependency; pipeline state, done-files and conductor lock remain in Commander.

- RPC backend runs persistent `pi --mode rpc` with strict JSONL, `get_state`, prompt dispositions and agent/tool events. It does not load `child.ts` or its auto-exit contract.
- `headless` is one-shot only. Persistent pipeline agents must use `rpc` or `tmux`.
- Instance records are stored per agent in `<cwd>/.pi/subagents/instances/<id>.json`; recovery never silently duplicates a live process.

## Команды

```
/spawn [agent] <task...>       # ручной спавн (без аргументов — интерактивный выбор)
/iterate [agent] <task...>     # спавн с FORK текущей сессии (ребёнок видит весь контекст)
/plan <task...>                # фазовый workflow: planner → worker → reviewer → test
/subagents doctor              # self-check окружения (tmux, surface, конфиг, агенты)
/subagents list                # живые агенты + последние завершённые (resume-пути, worktree)
```

`/plan` стартует фазу 1 (planner) сразу, а оставшиеся фазы выполняет сама модель по
приходу steer-результатов (каждая фаза — отдельная именованная панель
`plan: planner/worker/reviewer/test`, финал — сводка; фаза `test` гоняет тест-сьют/сборку
и чинит сломанные тесты).

## Как это работает

1. Родитель создаёт **детерминированный файл сессии** ребёнка
   (`~/.pi/agent/sessions/--<cwd>--/<ts>_<uuid>.jsonl`) и launch-скрипт
   (артефакты — в каталоге сессии, пригодны для отладки).
2. tmux: правый сплит панели родителя (`split-window -d -h -t $TMUX_PANE`,
   фокус не крадётся), окно переименовывается в имя агента.
   headless: `bash <скрипт>` поднимается detached-процессом, stdio — в
   `<script>.log` рядом с артефактами; поверхность — pid, без терминала.
3. Запуск — только через launch-скрипт (pane: `send-keys -l "bash <скрипт>"`,
   headless: spawn того же скрипта) — без shell-эскейпинга. Перед send-ом в pane —
   умный shell-ready: capture-pane-поллинг до маркера промпта (до
   `tmux.shellReadyMs`, по таймауту — send всё равно); headless не ждёт (spawn прямой).
4. Ребёнок пишет снапшоты активности (throttle 500ms) — по ним родитель
   классифицирует `starting / active · <tool> / waiting / stalled`. Виджет
   дополнительно считает токены/стоимость ребёнка (инкрементально из jsonl).
5. Завершение: sidecar `<file>.exit` (done/ping/error) — fast path (общий для
   pane и headless); исчезновение поверхности без sidecar — crash path; sentinel
   `__SUBAGENT_EXIT_$?` (в экране pane / в логе headless) — запасной детект.
6. Результат (`agent_done({summary})` — приоритет; иначе последний
   assistant-текст ребёнка + метаданные: токены, стоимость)
   прилетает в основную сессию steer-сообщением с карточкой: статус, время, путь
   к сессии, команда `pi --resume <file>`. `Ctrl+O` — развернуть.
7. v3: если автономный агент завершает ход **без текстового ответа**, вместо пустой
   карточки родитель получает ping («завершился без финального ответа») — возобновите
   через `resume_agent` с просьбой дать отчёт; карточка done без summary также
   помечена явно (noSummary + подсказка resume_agent). Автономным детям по умолчанию
   дописывается подсказка FINAL_REPORT (писать отчёт текстом в том же ходе, где
   завершаешь) — иначе модель часто закрывает ход только вызовом `agent_done`.

## Режимы сессии

- `standalone` (дефолт) — чистая сессия;
- `lineage` — чистая сессия со связью `parentSession`;
- `fork` — копия текущего диалога родителя (override `fork: true` в вызове).

## Определения агентов

`.pi/agents/<name>.md` (проект, приоритет) > `~/.pi/agent/agents/<name>.md`
(глобально) > bundled (`extensions/subagents/agents/`: `planner`, `scout`,
`worker`, `reviewer`). Тело файла — системный промпт/роль; frontmatter:

```yaml
---
name: scout
description: Быстрая разведка кодовой базы
model: anthropic/claude-haiku
thinking: minimal
tools: read, bash
skills: some-skill
session-mode: lineage-only   # standalone | lineage | fork
auto-exit: true              # самозакрытие после хода; ручной ввод отключает; дефолт при отсутствии дефа — true
interactive: false           # по умолчанию ¬auto-exit; интерактивным агентам дописывается completion-протокол (обязательный agent_done/agent_ping), автономным — FINAL_REPORT (текстовый отчёт в последнем ходе)
cwd: subdir                  # rel к проекту или abs
deny-tools: edit, write      # добавляется к --exclude-tools (запрет конкретных тулзов)
spawning: false              # true = агенту разрешён рекурсивный спавн
---
```

Bundled-агенты (работают из коробки, переопределяются своими файлами):
- `planner` — read-only план реализации (шаги, файлы, риски, проверка);
- `scout` — read-only разведка: «как работает X» с file:line;
- `worker` — реализация плана/задачи, прогон тестов, без коммитов;
- `reviewer` — ревью diff: вердикт, проблемы по severity, замечания.

## Конфигурация

Приоритет: defaults → `~/.pi/agent/subagents.json` → `<cwd>/.pi/subagents.json`
(только trusted-проекты) → env.

```jsonc
{
	"surface": "auto",              // "auto" | "tmux" | "headless" — см. ниже
	"tmux": {
		"handoff": "never",          // "ask" | "auto" | "never" (дефолт — не беспокоить)
		"sessionName": "pi",         // имя tmux-сессии для handoff
		"sessionCommand": "pi -c",   // команда нового pi (продолжить сессию)
		"shellReadyMs": 700          // max-ожидание готовности shell (умный shell-ready; 0 = не ждать)
	},
	"limits": { "maxConcurrent": 6, "maxRuntimeMs": 0 },  // maxRuntimeMs: 0 = без лимита
	"watch": { "intervalMs": 1000 },
	"watchdog": { "snapshotStaleMs": 30000, "stallRepingTicks": 30 },
	"widget": { "enabled": true },
	"cleanup": { "killSurfaceOnExit": true, "keepOnError": true },
	"child": { "extensions": "none" }
}
```

- `surface` — как ребёнок получает поверхность: `auto` (дефолт) — панель внутри
  tmux, headless-процесс вне (интерактивному без панели — warning, но спавн не
  отказывается); `tmux` — строгая панель (вне tmux спавн падёт с подсказкой);
  `headless` — никогда не открывать панель. Панель и headless-дети у одного
  родителя мешаются: каждый ребёнок помнит свой бэкенд.
- headless-ребёнок получает `PI_SUBAGENTS_PARENT_PID` и выходит, если родитель
  умер (держать pane не за чем — сайдкар всё равно некому прочитать).
- `limits.maxRuntimeMs` (0 = выкл) — жёсткий лимит времени ребёнка: на лимите
  родитель шлёт Escape/SIGINT, ещё через grace 15 с убивает и отдаёт
  error-карточку (exit 124).
- `child.extensions` — окружение субагента: `"none"` (дефолт) — детерминированный
  ребёнок без глобальных расширений (`--no-extensions`): глобальные расширения могут
  блокировать ход ребёнка (trust-диалоги, интерактивные промпты) и дают поверхность
  рекурсии; `"all"` — глобальные расширения доступны (если субагенту нужны твои тулзы).

- Уборщик сирот убирает и следы ДРУГИХ сессий этого проекта: в следе вторая
  строка — pid родителя; родитель мёртв (SIGKILL, `shutdown` не отработал) —
  панели-дети его закрываются, живой родитель — след не трогаем; legacy-следы
  без pid через сессии не обрабатываются (мёртвость родителя не доказать).
- `keepOnError` (панель упавшего ребёнка остаётся, чтобы посмотреть, что там) живёт ровно
  до ближайшего свипа уборщика сирот: после `finishSubagent` ребёнок больше не под опекой,
  а панель с вернувшимся shell и следом старше grace — обычный сирота. В простое подбора
  нет (без живых детей таймер наблюдения стоит), поэтому панель доживает до следующего
  спавна или `session_start` — посмотреть «что упало» надо успеть до него. Уборщик главнее.
- Панели закрываются только при выходе из pi (`session_shutdown` с reason `quit`);
  `/reload`, `/new`, `/resume` и форк панели не трогают. Раньше любой reload
  (например включение другого расширения) сносил все живые прогоны. После reload
  агенты остаются под наблюдением — карта `running` живёт на `globalThis` и новый
  экземпляр расширения подхватывает её на `session_start`; после смены сессии
  панели живут, но учёт снимается: результат вернуть в другую беседу нельзя.

- `tmux.handoff` — поведение при старте pi **вне** tmux (дефолт `never`:
  headless работает без переезда): `ask` — спросить (вариант «Never ask again»
  запишет `never`), `auto` — перезапустить сразу. Механика: `tmux new-session -d -A -s pi
  'pi --session <текущий файл сессии>'` (detached-сессия, attach: `tmux a -t pi`)
  + graceful shutdown текущего процесса — сессия продолжается внутри tmux.
- env-оверрайды: `PI_SUBAGENTS_SURFACE=auto|tmux|headless`,
  `PI_SUBAGENTS_HANDOFF=ask|auto|never`,
  `PI_SUBAGENTS_MAX_CONCURRENT=N`, `PI_SUBAGENTS_MAX_RUNTIME_MS=N`,
  `PI_SUBAGENTS_STALL_MS=N`,
  `PI_SUBAGENTS_STALL_REPING_TICKS=N`, `PI_SUBAGENTS_SHELL_READY_MS=N`,
  `PI_SUBAGENTS_DISABLED=1`.
- Флаг CLI: `--subagents-disabled` (аварийный отбой на запуск).

## Watchdog

Снапшот старше `snapshotStaleMs` (30 с), если ребёнок «залип» в работе,
помечает `stalled` + уведомление. Пока stall держится — повторные уведомления каждые
`stallRepingTicks` тиков (дефолт 30; 0 — только первое). Тихий «waiting» (ход завершён,
сессия открыта) ложным stall не считается. Восстановление — тихо (виджет).

Уведомление — не остановка. Останавливает `limits.maxRuntimeMs`: Escape →
grace 15 с → kill → error-карточка (см. «Конфигурация»).

## Тестирование

```bash
node test/subagents.test.mjs   # unit: конфиг, definitions, seed-режимы, tmux-команды (fake runner), watchdog,
                               # usage, shell-ready + v4: surface/worktree/timeout/headless (включая реальные
                               # git-worktree и spawn-процессы)/recent
node test/smoke.test.mjs       # smoke: загрузка index.ts/child.ts через jiti
```

Интеграционный чек-лист выполнен 2026-09-24 (tmux 3.6, локальная LLM): пункты 1–7
пройдены; пойманы и исправлены пять интеграционных багов — path-дубль в seed-файле
(`sessionsRootFor`), auto-exit отключался первым промптом (`sawAgentStart`), TOCTOU-гонка
лимита (синхронное резервирование слота), handoff без `-d` не создавал сессию,
глобальные расширения блокировали ребёнка (`--no-extensions` по умолчанию).

v2-чек-лист (2026-09-24):
8. `/subagents doctor` — отчёт-сообщение со всеми чек-ами.
9. Спавн медленной задачи — в виджете растёт счётчик `· N tok`.
10. `/iterate "…"` — форк-спавн: ребёнок видит контекст родителя (спросить у него
    «что обсуждали до меня?»).
11. `spawning: true` (агент-«босс») — босс спавнит внучку; результат внучки
    приходит боссу, босс самозакрывается, родитель получает карточку босса.
12. `/plan <task>` — панель `plan: planner` + steer-инструкция; модель продолжает
    фазы worker → reviewer.
13. Умный shell-ready: спавн на медленном shell (login-баннер) не теряет launch.

v4-чек-лист:
14–16 проверены живым прогоном 2026-12-28 (headless-цикл с моделью: launch →
--print → sidecar done → снапшот; попутно найден и исправлен регресс разбиения —
`session_shutdown` падал с ReferenceError и не закрывал панели при выходе).
Пункты 17–21 — ручные:
14. Вне tmux (`handoff: never` по дефолту): spawn → ребёнок headless-процессом,
    результат пришёл, `*.launch.sh.log` непустой.
15. `surface: auto` в tmux: spawn → панель (как раньше); interactive-спавн вне
    tmux → warning + headless.
16. `worktree: true` → `<repo>.worktrees/<slug>-<id>` на ветке `subagent/...`,
    общее дерево не тронуто, карточка содержит путь/ветку.
17. `agent_done({summary})` — в карточке именно summary, а не последний текст.
18. `PI_SUBAGENTS_MAX_RUNTIME_MS=20000` на долгой задаче → Escape, через 15 с
    error-карточка (exit 124).
19. `kill_agent` — панель/процесс закрыты, error-карточка (exit 137).
20. `/subagents list` — живые + последние результаты с resume-путями.
21. Убийство родителя (SIGKILL) при живом headless-ребёнке: ребёнок выходит
    сам на следующем событии активности (сторож по parent pid).

Ручной интеграционный чек-лист:

1. В tmux: `spawn_agent {agent: <echo-агент>, task}` → виджет
   starting → active → done; карточка результата со steer.
2. `interrupt_agent` — ход прерван, панель жива, статус waiting.
3. `resume_agent` по файлу сессии — диалог продолжается; ответ на `agent_ping`.
4. Заполнить `maxConcurrent` — 7-й спавн получает ошибку-лимит.
5. Убить панель (`tmux kill-pane`) — error-карточка «surface disappeared».
6. `PI_SUBAGENTS_HANDOFF=ask` вне tmux → handoff-диалог → перезапуск внутри
   tmux → сплиты работают (с дефолтным `never` спавн идёт headless без диалога).
7. `PI_SUBAGENTS_DISABLED=1` / `--subagents-disabled` — spawn возвращает «disabled».
8. Во время работы субагента — `/reload`: панель жива, виджет вернулся,
   результат пришёл как обычно.

## Устранение неполадок

- `PI_SUBAGENTS_DEBUG_LOG=<file>` (у child) — лог обработанных событий child-расширения
  (для отладки auto-exit/sidecar).
- Артефакты запуска (launch-скрипт, system prompt, activity-снапшот, а у headless
  ещё и `*.launch.sh.log` со stdout/stderr ребёнка) лежат в
  `<sessionDir>/artifacts/<childId>/` — launch-скрипт можно перезапустить вручную
  (`bash launch.sh`) и смотреть, что именно запускается.
- Если child завис «в диалоге» — это глобальные расширения: уберите их из child
  (`child.extensions: "none"`, дефолт) или ответьте в панели вручную.

## Ограничения

- Ручной ввод в headless-ребёнка невозможен (нет панели) — только `resume_agent`;
  для интерактивных агентов панель предпочтительнее (`surface: tmux` внутри tmux).
- SIGKILL родителя оставляет живым и headless-ребёнка до конца хода — сторож по
  `PI_SUBAGENTS_PARENT_PID` срабатывает на следующем событии активности; pane-сирот
  добирает уборщик, headless — авто-выходом.
- Worktree после `worktree: true` не убирается ничем: review/merge/cleanup —
  человек (`git worktree remove <путь> && git branch -D <ветка>`).
- `--tools` (allowlist) сужает и расширения — child-инструменты
  (`agent_done`, `agent_ping`) добавляются в список автоматически.
- Канал родитель→ребёнок внутри живого хода (steer в ребёнка) есть только как
  pane-дописывание; RPC-бэкенд (`pi --mode rpc`) — в бэклоге.
