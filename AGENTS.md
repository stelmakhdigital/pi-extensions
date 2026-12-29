# AGENTS.md — pi-extensions

Репозиторий-коллекция расширений для [pi](https://pi.dev) coding agent. Репозиторий = один git-пакет.

## Структура
- `extensions/<name>/index.ts` — расширение (один файл + README.md, без per-extension манифестов/package.json)
- `package.json` — корневой; регистрация расширений: `"pi": { "extensions": ["extensions/<name>/index.ts", ...], "skills": [...] }`
- `test/<name>*.test.mjs` — самодостаточные smoke-скрипты (jiti + стаб `ExtensionAPI`): `npm test` прогоняет все, `node test/<файл>` — один
- `skills/<name>/` — методички (`SKILL.md` + `references/`, у ui-review, polish-loop и
  session-insights ещё `scripts/`, у polish-loop `templates/`), регистрируются в `package.json` → `pi.skills`
- `README.md` — одна таблица «все расширения» (что делает + чем включать/выключать);
  подробности — в README самого расширения (он ссылается из таблицы) и в тематических
  разделах ниже. Новое расширение — строка в таблицу, фильтр в «Установка по
  отдельности» и ветка в «Структура».
- Ревью-знание — в скиллах, а не в промпт-шаблонах и не в сниппетах: бэкенд —
  `skills/backend-review/`, код экранов — `skills/ui-review/references/code.md`.
- Фронтенд-дефолты (палитра, раскладки, словарь контролов, hero-правила) — только в
  `skills/ui-design/` (`build.md`, `anti-patterns.md`), не в `system-rules/APPEND_SYSTEM.md`:
  always-on стилевые запреты действуют на каждую задачу, банют hue-семейства оптом и
  оставляют на всех экранах один остаток — это источник гомогенизации. В always-on держим
  только дисциплину готовности (скриншот, дев-сервер, «первый экран — сам продукт») и
  указатель на скилл. Направление выбора снижается дивергенцией трёх направлений (шаг 2
  `ui-design`); Originality судей polish-loop — самый тяжёлый критерий.
  Аргументы принимает `/skill:<имя> <запрос>` (docs pi «Skills»), той же командой
  скилл форсится, если модель не подхватила его по описанию. Не дублировать чужие
  ревью-материалы: whole-repo аудит — `skills/repo-audit/`, backend diff —
  `skills/backend-review/`, правки без изменения поведения — `skills/refactor/`,
  замеры вёрстки — `skills/ui-review`; в своём скилле только недостающая часть
  (специфика домена) и ограничение «без правок». Сниппет — короткое правило на
  каждое сообщение прогона; пересказ скилла в сниппете не держать.
- `.github/workflows/ci.yml` — npm ci + `npm test` на Node 22 (ubuntu-24.04). Playwright
  приходит с `npm ci`, системные библиотеки chromium и `bubblewrap` — отдельные шаги с
  `continue-on-error`: без них ui- и sandbox-e2e печатают skip и прогон остаётся зелёным.
- Релизный тег = версия из package.json и ставится на коммит релиза. Иначе теги
  разъезжаются: v0.4.0/v0.4.1 помечены 2026-12-20, а version 0.6.0 в манифесте лежит
  с 2026-11-26 — внутри этих тегов уже лежала 0.6.0.
- В рабочем дереве — только то, что в git. Итог сессии идёт в коммит, в README расширения
  или сюда, а не в заметки: `.memory/` здесь НЕ заводим. Артефакты инструментов не
  коммитятся и в дереве не копятся: `.session-insights/` (отчёты и черновики скилла),
  `__pycache__/`, `tmp-*/`, `ui-review/`, `graft/`. Закрытый план из `docs/plans/` убираем
  `git rm` (решения остаются в истории) и пустой каталог не оставляем.

## Как устроены расширения (паттерн, см. bash-guard)
- SDK: `import ... from "@earendil-works/pi-coding-agent"` (peerDependency).
- Блокировка tool calls: `pi.on("tool_call", async (event, ctx) => { if (!isToolCallEventType("bash", event)) return; ... return { block: true, reason: "..." }; })`
- Слэш-команда: `pi.registerCommand("name", { description, handler })`; CLI-флаги: `pi.registerFlag("--name-...")`.
- Статус-иконка в футер: `ctx.ui.setStatus(" <name>", text)` — **ключ с пробелом в начале** (сортировка/обрезка футера). Выкл-бейдж: `theme.bg("toolErrorBg", theme.bold(theme.fg("error", " ⚠ XX OFF ")))`; сброс: `setStatus(key, undefined)`.
- Toggle-состояние guard-расширений (bash-guard/dir-guard/text-guard/injection-guard) — персистентно: `extensions/guard-state.ts` → `<agentDir>/guard-state.json` (переживает `/reload`, resume и `pi -c`; новая сессия с пустой историей сбрасывает к дефолтам; в субагентах файл не читается — fail-safe).
- Общее состояние вне factory — модуль-синглтон (`extensions/yolo-mode.ts`, `extensions/untrusted.ts`, `extensions/sandbox-state.ts`): export-функции + подписчики, состояние в переменных модуля. Так guard'ы видят режим друг друга, не импортируя чужой index.ts.
- Клавиши расширений (`pi.registerShortcut`): занятые pi ключи не трогать — регистрация
  даёт warning и забирает клавишу у built-in (например `ctrl+o` = app.tools.expand,
  `shift+ctrl+o` = app.tree.filter.cycleBackward). Полный список дефолтов — `defaultKeys` в
  `dist/core/keybindings.js` установленного pi, сверяться перед новым ключом. `shift+ctrl+...`
  различаются только при CSI-u (kitty protocol, tmux `extended-keys on`, приходит как
  `ESC[111;6u` для Ctrl+Shift+O); без CSI-u клавиша молча не работает, и остаётся слэш-команда —
  проверять матчем `matchesKey("\x1b[111;6u", "shift+ctrl+o")`, а не наугад. Свободные
  Alt+буквы не занимаем; историческое исключение — `alt+s` у prompt-snippets, это единственная
  клавиша расширений в репозитории.
- Попапы (`ctx.ui.custom`) ограничивают высоту терминалом сами: pi-tui inline-компонент
  не обрезает, и попап длиннее терминала теряет нижние строки (варианты без возможности
  выбрать). Общее окно строк и `termRows(tui)` — `extensions/scroll-window.ts`; кэш строк
  попапа ключится и по строкам, не только по ширине.
- Порядок `pi.extensions` значим (цепочка хендлеров идёт по нему): `yolo` первым (`project_trust` до sandbox), `dir-guard` до `bash-guard` (жёсткая граница путей раньше, чем пользователь уже подтвердил команду), `sandbox` последним из меняющих `input.command` (guard'ы разбирают сырую команду, не обёртку bwrap). Force-include `+path` в фильтрах дописывает файл в конец и порядок ломает.
- Sandbox мутирует команду после guard'ов, поэтому `bash-guard` узнаёт об изоляции не по тексту команды, а через предикат `registerSandboxProbe`/`sandboxIsolates` (`extensions/sandbox-state.ts`): изолированную команду не спрашивает, «пол» держит, сбой предиката = спрашивать.
- Изменение результата инструмента: `pi.on("tool_result", ...)` возвращает `{ content }` (хендлеры цепочкой, порядок = порядок загрузки в `package.json`). Список путей учётных данных — один на dir-guard и injection-guard: `extensions/secret-paths.ts`.
- Glob-паттерны конфигов guard'ов компилирует общий движок `extensions/glob.ts` с ДВУМЯ диалектами (`tg-path-suffix`: суффикс пути, `**`; `ig-full`: полный путь, `*` через `/`) — семантика намеренно разная, побайтовая эквивалентность исходным реализациям закреплена golden-тестом `test/glob.test.mjs`; менять диалекты нельзя без миграции конфигов.
- Хуки/типы: `docs/extensions.md` и `dist/core/extensions/types.d.ts` в `@earendil-works/pi-coding-agent` (версия в `~/.pi/agent/install/releases/<ver>/node_modules/`).
- `ToolCallEventResult`: `{ block?: boolean; reason?: string; terminate?: boolean }`; input мутируется in place; ошибка хендлера = fail-safe блок.

## Проверки
- `npm test` — все smoke-тесты. Внешних сервисов не требуют, tmux для тестов не нужен.
- Песочница (`extensions/sandbox`): e2e-проверки имеют смысл только на Linux с рабочими
  user namespaces. Без bwrap они печатают `skip ...` и не валят прогон. Фикстуры
  `$HOME/pi-sbx-fixture*` создаются на время прогона и удаляются в конце.
- Пути в тестах — от `os.homedir()` / `import.meta.url`. Зашитых путей конкретного
  пользователя быть не должно: на чужой машине смоук падает сразу.
- Живые прогоны subagents — вне `npm test` (файлы не заканчиваются на `.test.mjs`), нужен tmux,
  идут ~3 минуты (grace 120 с настоящий, не фейковый):
  `test/subagents-orphan-live.mjs` — уборщик сирот на общем сервере (в СВОЕЙ сессии; для
  `new-window -P` обязателен прикреплённый клиент, без него tmux 3.7 отвечает
  «no current client» и exit 1, панель при этом создав);
  `test/subagents-child-live.mjs` — приватный сервер `tmux -L pi-sub-child-e2e`, реальный
  `spawnAgentInternal` и воспроизведение инцидента 6145554 (панель живого ребёнка с
  `pane_current_command=bash` не должна закрываться; контрольная панель той же формы без
  опеки обязана закрыться — без неё прогон ничего не доказывает). Фаза 2 — смерть ребёнка
  без `.exit`: sentinel в панели, `steer`-доставка, и зафиксированный контракт `keepOnError`
  (панель сохранена, в простое подбор стоит, забирает ближайший свип). «pi» в дочерней панели —
  функция из `BASH_ENV`, живущая потомком bash: живой child без токенов модели.
  Живой e2e инструментов — `test/tools-live.mjs` (тот же класс, вне `npm test`, ~15 минут):
  настоящий pi + реальная модель (`PI_LIVE_MODEL`, по умолчанию 1cat/Qwen3.8…), клавиши в
  диалоги ask_user_question/bash-guard/dir-guard/edit-fresh; агент-dir изолирован симлинками,
  грузятся только проектные расширения.

## Тесты guard'ов
- Каждый guard-тест обязан вызвать `isolateGuardEnv()` из `test/env.mjs` до
  загрузки расширений: `PI_YOLO=1`/`PI_SUBAGENT_DEPTH` в оболочке читаются в
  момент блокировки, и тест молча проверяет «всё разрешено», оставаясь зелёным.
- Тесты, которые переключают режим guard'а (`/dir-guard`, `/bash-guard`), пишут
  `<agentDir>/guard-state.json`; следующий блок в том же прогоне читает его на
  старте своего factory. Перед блокирующими проверками — пин состояния
  (см. `pinGuardState` в `test/dir-guard-smoke.test.mjs`), либо свой
  `PI_CODING_AGENT_DIR` в tmp (см. `test/bash-guard-sandbox.test.mjs`).
- Взаимодействие расширений проверяется по общему мосту, а не по тексту команды:
  `test/bash-guard-sandbox.test.mjs` поднимает предикат через
  `registerSandboxProbe`, `test/smoke.test.mjs` проверяет реальный предикат
  sandbox'а (нет предиката — guard спрашивает, а не разрешает).

## Состояние
- graft вынесен в отдельный пакет `pi-graft` (2026-11), отсюда ушёл целиком. Остались
  только ключи статуса с префиксом `z-` и комментарии при них: исторически бейдж должен
  был вставать после иконок graft/другие расширения, порядок в футере держится на `localeCompare`
  этих ключей. Префиксы не переименовывать; не-`z-` ключей два: `gen-speed` и `edit-fresh`
  сознательно взяли `a-`, чтобы идти первыми.
