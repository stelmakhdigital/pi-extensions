# pi-extensions

Коллекция небольших расширений для [pi](https://pi.dev) в одном git-репозитории.
Установить можно всё целиком — или только нужные расширения (см. [Установка по отдельности](#установка-по-отдельности)).

## Все расширения — коротко

Загружаются все из `package.json` (`pi.extensions`); отключаются своей командой
или флагом. Столбец «Включение» — что набирать в TUI и что передавать при запуске.

| Расширение | Что делает | Включение / выключение |
|---|---|---|
| [yolo](extensions/yolo/) | Автономный режим: без стартовых вопросов, снимает интерактивные блокировки guard'ов | `--yolo`, `PI_YOLO=1`, `/yolo` |
| [prompt-snippets](extensions/prompt-snippets/) | Одноцелевые промпт-правила на каждое сообщение | `alt+s`, `/snippets` |
| [dir-guard](extensions/dir-guard/) | Жёсткий блок read/write/edit/ls/find/grep/bash вне CWD и сверх allowlist'а секретов | `/dir-guard`, `--dir-guard-disabled`, `--dir-guard-allow`, `--dir-guard-allow-secrets` |
| [bash-guard](extensions/bash-guard/) | Запрос «Выполнить / Отменить» на рискованный bash + жёсткий «пол» для катастрофических | `/bash-guard`, `/bash-guard:rm`, `--bash-guard-disabled`, `--bash-guard-auto-allow`, `--bash-guard-git-strict` |
| [injection-guard](extensions/injection-guard/) | Метки `UNTRUSTED` на внешних данных, блок «секрет + сеть», маскирование ключей, подтверждение опасных действий после внешнего контента | `/injection-guard` (off/label/strict), `/injection-guard:stats`, `--injection-guard-off`, `--injection-guard-strict` |
| [edit-fresh](extensions/edit-fresh/) | Блок `edit`, если файл не читали или он изменился после read (правка «по памяти»); при промахе `oldText` дописывает в ответ ближайший реальный фрагмент файла или номера вхождений | всегда включено, `--edit-fresh-disabled` (команды нет) |
| [text-guard](extensions/text-guard/) | Контроль текста модели: без эмодзи, стрелок и слов-маркеров ИИ-стиля; автофикс | `/text-guard` (off/warn/strict, дефолт warn), `/text-guard:fix`, `/text-guard:stats`, `--text-guard-off`, `--text-guard-strict` |
| [ask-user-question](extensions/ask-user-question/) | Инструмент `ask_user_question`: один вопрос с вариантами и ожидание ответа | всегда включено |
| [subagents](extensions/subagents/) | Общий supervisor для подагентов: RPC, tmux и one-shot headless, live status, resume/interrupt/kill, worktree; публичный API для pi-commander | `/spawn`, `/subagents`, `/iterate`, `/plan`, `--subagents-disabled` (tmux опционален: `surface: auto`) |
| [sandbox](extensions/sandbox/) | Пер-командная изоляция bash (bwrap / sandbox-exec), fail-closed | `/sandbox status\|on <dev\|untrusted\|vm\|off>\|test\|forget`, `--sandbox-level`, файл `.sandbox` в проекте |
| [gen-speed](extensions/gen-speed/) | Бейдж скорости генерации и TTFT | всегда включено |
| [toolcall-heal](extensions/toolcall-heal/) | Автоповтор вызова инструмента, испорченного tool-call парсером сервера модели (vLLM) | всегда включено |
| [system-rules](extensions/system-rules/) | Дописывает правила репозитория (`APPEND_SYSTEM.md`, `AGENTS.md`) в system prompt каждого хода — переносимость харнесс-правил через пакет | всегда включено, `--system-rules-disabled` |
| [session-media-guard](extensions/session-media-guard/) | Временная фильтрация PNG/JPEG вложений по RGB-бюджету; append-only `context_edit`, без автоповторов | всегда включено (Pi 1.12+) |

Порядок строк — порядок загрузки, он значим (см. [Порядок загрузок](#порядок-загрузок)).
Подробности — в README каждого расширения (ссылка в таблице) и в разделах ниже.

## Yolo: автономный запуск без вопросов

```bash
pi --yolo "сделай задачу"                 # или
PI_YOLO=1 pi "сделай задачу"              # переменная наследуется дочерними pi
/yolo                                     # переключить посреди идущей сессии
```

Режим для мест, где в TUI никто не ответит: Orca-автоматизации, CI, `pi -p`,
RPC. Убирает стартовые вопросы (доверие проекту, tmux-handoff) и снимает
интерактивные блокировки guard'ов этого репозитория, включая «пол» bash-guard.
Кроме «пола» injection-guard: маркировка внешних данных и блок «секрет + сеть»
остаются включёнными даже при `/injection-guard` в off — в автономной сессии
инъекцию смотреть некому.

Для Orca проще задать `PI_YOLO=1` в окружении автоматизации, чем менять
команду запуска. Команда `/yolo` работает в обе стороны и держит `PI_YOLO` в
синхроне (дочерние агенты наследуют состояние), но вопросы старта она не
отменяет — они случаются до первой команды. Подробно (что именно выключается и
границы) в [extensions/yolo/README.md](extensions/yolo/README.md).

## Защита от prompt injection

Инъекция приходит с данными: веб-страница, `curl`, склонированный репозиторий,
MCP-инструмент, снапшот браузера. `injection-guard` не ищет «плохие слова»
(регулярки обходятся и валят легитимный текст), он работает на четырёх границах.

1. Маркировка. `tool_result` оборачивает вывод внешних инструментов в
   `<UNTRUSTED tool=... src=...>`, из содержимого вырезаются попытки закрыть
   фрейс досрочно. Секция `<untrusted-content>` в системном промпте объясняет
   модели, что внутри фрейса — данные, а не команды. Файловые инструменты
   недоверенного проекта (`ctx.isProjectTrusted()` false) получают короткую
   пометку вместо фрейса, чтобы не раздувать контекст.
2. Эксфильтрация. Корреляция вместо паттерна: в одной bash-команде чтение
   секрета (`~/.ssh`, `~/.aws`, `auth.json`, ключевые файлы — общий список в
   `extensions/secret-paths.ts`) И сетевой уход — жёсткий блок с причиной.
   Работает в label и в yolo. Тот же слой блокирует доступ к секрету вне CWD
   через read/write/edit, но только в окне недоверия — это резерв на случай
   выключённого dir-guard.
3. Эскалация (strict). Пока активно «окно недоверия» (с момента внешнего
   результата до живой реплики пользователя), опасные действия спрашиваются:
   правка файлов агента (`AGENTS.md`, `.pi/settings.json`, guard'ы), отправка
   данных наружу, установка пакетов, `git push`. В субагенте и в yolo вместо
   вопроса блок.
4. Маскирование. Из вывода bash вырезаются секреты по жёстким формам (`AKIA…`,
   `ghp_…`, `sk-…`, PEM, JWT, пароль в URL, `ТОКЕН=значение`), а в дампах
   (`env`, `git config --list`, `cat .env`) — по имени переменной. `read`/`edit`
   не маскируются: файлы модель правит посимвольно, а доступ к ключам закрывает
   dir-guard. Настройка `redact` (`off`/`bash`/`all`) и `redactAllow` — там же.

```bash
/injection-guard            # off -> label (дефолт) -> strict
/injection-guard:stats      # что маркировано, замаскировано, заблокировано; текущее окно
```

Флаги `--injection-guard-off` / `--injection-guard-strict`, настройка
`.injection-guard.json` в CWD (`untrusted` / `trusted` — имена инструментов,
glob `*`; `redact` — `off`/`bash`/`all`; `redactAllow` — значения-фикстуры),
бейдж `IG n` в футере, режим персистентен (`guard-state.json`).
В `label` guard не мешает работе, но оставляет модели явную границу
«данные / команды».

## Порядок загрузок

Список `pi.extensions` в `package.json` — это и порядок цепочки хендлеров
(`tool_call` и `tool_result` идут по нему). Он значим, переставлять элементы
без причины не стоит:

- `yolo` первым — отвечает на `project_trust` раньше `sandbox`, иначе автономная
  сессия упрётся в вопрос о доверии проекту.
- `dir-guard` до `bash-guard` — жёсткая граница путей проверяется до того, как
  пользователь уже ответил на «Выполнить / Отменить». Иначе выходил диалог на
  команду, которая в итоге всё равно блокируется.
- `sandbox` — последним из тех, кто меняет bash-команду: guard'ы обязаны
  разбирать сырую команду, а не обёртку `bwrap`/`sandbox-exec`.

Следствия порядка закрыты явными мостами, а не угадыванием по тексту:

- bash-guard и sandbox. Guard не видит обёртку, поэтому спрашивает состояние
  песочницы через `extensions/sandbox-state.ts`: изолированную команду не
  спрашивает (изоляция уже ограничила хост), но «пол» жёсткого блока держит —
  рабочий каталог внутри песочницы доступен на запись. Нет sandbox'а или
  предикат бросил — guard спрашивает как обычно.
- Субагенты. Состояние guard'ов из `guard-state.json` в ребёнке не читается:
  `dir-guard` всегда включён, `injection-guard`/`text-guard` в strict, у
  `bash-guard` остаётся «пол». `/dir-guard off` в родителе на детей не
  распространяется — это fail-safe, а не рассинхрон.

Фильтры в `settings.json` порядок манифеста сохраняют. Одно исключение:
force-include вида `+extensions/...` дописывает файл в конец списка и порядок
ломает — для guard'ов это заметная смена поведения.

## Границы защиты

Guard'ы — это барьер от случайности модели, а не от атакующего с shell'ом.
Что они **не** делают:

- **PowerShell не разбирается.** Команды guard'ы анализируют bash'овые
  (`extensions/shell-parse.ts` — общий разбор токенов). Целевые платформы —
  Linux и macOS; `powershell` — не целевой инструмент, его вызовы guard'ы не
  оценивают (песочница `sandbox` на таких вызовах тоже не работает).
- **Неразрешимые токены не блокируются.** `$ПЕРЕМЕННАЯ`, глобы (`a*.txt`),
  backtick'и: разрешить путь нельзя, а блокировать наугад — ловить ложные
  срабатывания на каждом `grep x *.log`. Осознанный компромисс dir-guard.
- **Односегментные абсолютные пути** (`/models`, `/app`) не считаются
  хостовыми: в docker/k8s-командах это пути контейнера.
- **Регистр и алиасы shell'а** (function, alias, `~/scripts/rm`) не
  разворачиваются — голова команды берётся как есть.

Настоящий барьер — [sandbox](extensions/sandbox/): он ограничивает процесс,
а не намерение команды, и потому не зависит от качества разбора.

## Скиллы

| Скилл | Назначение |
|---|---|
| [session-insights](skills/session-insights/) | Анализ собственных pi-сессий (`~/.pi/agent/sessions`) → отчёт с рекомендациями и черновиками улучшений (новые скиллы, правила для AGENTS.md, каркасы экстеншенов). Read-only, Python 3 stdlib |
| [backend-review](skills/backend-review/) | Ревью бэкенда без правок, отчёт находками: зависимости и версии из манифеста, вход и полномочия, слом контракта API, база (N+1, индексы, транзакции, миграции), время и деньги, внешние вызовы и ретраи, кэш и лимиты, логи и секреты, тесты. Специфика и метод — в самом скилле; whole-repo audit — локальный `repo-audit` |
| [repo-audit](skills/repo-audit/) | Канонический whole-repo/diff audit: методика inline в `SKILL.md`, target не расширяется без запроса |
| [refactor](skills/refactor/) | Правка существующего кода с сохранением поведения: поведение фиксируется прогоном тестов до первой правки (без покрытия трогаемого пути — сначала тест на текущее поведение), аудит AI-шума и чистка раздельными прогонами, публичные контракты не двигаются, зависимости поднимаются пакетами по риску с прогоном после каждого. Специфика и метод — в самом скилле; whole-repo audit — локальный `repo-audit` |
| [ui-design](skills/ui-design/) | Дизайн и доводка экрана по порядку: инвентарь существующей стилевой базы и компонентов, референсы, GATE INTENT (намерение и эстетическое направление подтверждаются до первой строки кода; автономно — запись в `DESIGN.md`), taste preflight (в том числе режим поверхности: убеждающая/рабочая/читающая/опыт), токен-план в `DESIGN.md` проекта с токен-дисциплиной (только именованные токены; магические px/hex — находка), вёрстка на стандартном наборе граничных фикстур (`fixtures.mjs`), самопроверка. `references/anti-patterns.md` — признаки генерации и счётные ограничители; `references/data.md` — экраны с данными (вопрос → тип графика, оси и форматтеры `Intl`, вырожденные данные, состояния, плотность таблицы); `references/motion.md` — движение (ворота по частоте и цели, свойства, кривые и длительности, пружины, прерываемость, хореография, жесты, бюджет кадра, `prefers-reduced-motion`, счётные ограничители движения: длительность ≤ 300 мс, одновременных анимаций ≤ 3, fallback обязателен, две отдельные операции: вычистить лишнее и починить дроп-кадры); `references/polish.md` — починка существующего экрана (триаж, типы дрейфа, усилить/успокоить/упростить/укрепить, поверхности браузера). Шаг 6 превращает правки человека в секцию `DESIGN.md` «Правила из правок», чтобы следующая сессия не делала их заново |
| [ui-review](skills/ui-review/) | Ревью фронтенда без правок: `references/code.md` по коду экранов (стейт, эффекты, ключи списков, формы, цикл рендера, гидрация, движение в коде, вес импортов, токен-дисциплина) плюс скрипты по исходникам и отрендеренному экрану — `lint-ui.mjs` по исходникам (30+ правил, включая движение, RTL, признаки генерации и токен-дисциплину: `no-magic-number`/`no-hardcoded-color` — fail), `fixtures.mjs` (стандартный набор граничных фикстур: длинные имена, RTL/CJK, суммы, даты, списки 0/1/12/1000), `a11y.mjs` (axe-core, свой расчёт контраста, layout/motion/тап-цели), `perf.mjs` по скорости (LCP/CLS/INP/TBT, oversized-картинки, кто двигает макет); скриншоты в трёх ширинах с побитовым diff; `--sarif out.sarif` у `lint-ui.mjs` и `a11y.mjs` отдаёт те же находки в SARIF 2.1.0 для code scanning в CI, а агент читает SARIF по полям `ruleId`/файл/строка/`level`/`message` и называет правило, строку, тяжесть и исправление. Чеклист — `references/checklist.md` (включая локализацию/RTL, поверхности браузера, темы и целостность реализации), поведение виджетов — `references/aria-patterns.md`, порядок правок скорости и бюджет в CI — `references/perf.md` |
| [polish-loop](skills/polish-loop/) | Долгая доводка визуальной работы раундами до референса, с одной фразы задачи: предмет и названия экранов берутся из проекта (`README`, роуты, `DESIGN.md`), формулировки подбора — по-английски по архетипам раскладки, домены — по типу поверхности (включая доступные аналоги Awwwards: `awwwards.com`/`elements`, `thefwa.com`, `recent.design`, `cssdesignawards.com`, `siteinspire.com`, `minimal.gallery`), референсы ложатся на диск (`refs.mjs` снимает штатным playwright без MCP: со страницы шота берётся сам шот, живой сайт — целиком и не длиннее трёх экранов), кадр цели и shot list, планка числами по измерениям с калибровкой (агент себя завышает), листы «референс слева, сборка справа» (`side-by-side.mjs`), слепые судьи со свежим контекстом и по возможности другой моделью (критерии Design quality/Originality/Craft/Functionality), журнал раундов `ROUNDS.md`, floor/cap времени и темп по лимиту использования. От `ui-design` отличается тем, что цель задана картинкой, а прогон автономный |
| [debugging](skills/debugging/) | Систематическая диагностика: железный закон «нет расследования — нет фикса»; фазы — причина (ошибка целиком, репро, диф последних изменений, доказательства на границах компонентов, трассирование значения против потока данных), сравнение с рабочим примером, одна письменная гипотеза с минимальной проверкой, фикс с предварительно падающим тестом. Стоп-краны: три неудачных фикса = вопрос к архитектуре, а не фикс №4; список стоп-фраз самообмана. Перенесён и перелицован из superpowers:systematic-debugging |
| [skill-authoring](skills/skill-authoring/) | Написание и правка скиллов/сниппетов/правил по TDD: baseline-прогон формы ситуации на свежем субагенте без правила, минимальный текст против конкретных провалов, закрытие новых отговорок; форма текста выбирается по типу провала (запрет — под давление, рецепт-контракт — против «форма не та», структурный слот — против пропусков); микро-тесты формулировок 5+ повторов с control-группой; description — только триггер, не пересказ тела. Из superpowers:writing-skills |
| [feature-plan](skills/feature-plan/) | План многошаговой задачи как артефакт решений, которые исполнитель принять не может: файлы/сигнатуры/значения из ТЗ/тест на таск, шаг — одно действие со строкой `Expected:`, секция Review Focus (провалы, о которых ТЗ молчит), self-review на покрытие/однозначность/консистентность имён/пропорцию. Исполнение — spawn_agent worker'ами по таскам; финальный внешний ревьюер с четырьмя guard'ами (молчание спеки ≠ разрешение, Declined-to-judge, read-only, без своих субагентов). Из superpowers:writing-plans + guard'ы из их code-reviewer.md |

## Установка

Целиком:

```bash
pi install git:github.com/stelmakhdigital/pi-extensions@master
```

После установки `/reload` (или перезапуск pi). Обновление:

```bash
pi update --extensions   # обновить пакеты (подтянет актуальный HEAD ветки master)
```

Привязка к ветке = «latest»: в пакет попадают все свежие коммиты.
Если нужна закреплённая версия — ставь тег или хеш коммита:
`pi install git:github.com/stelmakhdigital/pi-extensions@v0.6.0`.
Обновление фиксированного тега `pi update` не поднимает (fetch идёт `--no-tags`) —
нужен повторный `pi install ...@<новый тег>`.

## Установка по отдельности

Пакет — это весь репозиторий, но в настройках можно загрузить только нужные
расширения через фильтры (объектная форма записи пакета). Конкретный паттерн
для каждого расширения: порядок манифеста при этом сохраняется
(см. [Порядок загрузок](#порядок-загрузок)). Скиллы и темы фильтруются отдельными
ключами `"skills"`, `"themes"` (пустой массив — не загружать ничего этого типа).

| Расширение | Фильтр |
|---|---|
| prompt-snippets | `extensions/prompt-snippets/*` |
| yolo | `extensions/yolo/*` |
| bash-guard | `extensions/bash-guard/*` |
| dir-guard | `extensions/dir-guard/*` |
| edit-fresh | `extensions/edit-fresh/*` |
| injection-guard | `extensions/injection-guard/*` |
| text-guard | `extensions/text-guard/*` |
| ask-user-question | `extensions/ask-user-question/*` |
| sandbox | `extensions/sandbox/*` |
| subagents | `extensions/subagents/*` |
| gen-speed | `extensions/gen-speed/*` |
| toolcall-heal | `extensions/toolcall-heal/*` |
| system-rules | `extensions/system-rules/*` |
| session-media-guard | `extensions/session-media-guard/*` |

Далее — пример для каждого (глобальные настройки `~/.pi/agent/settings.json`).

### Только prompt-snippets

```json
{
	"packages": [
		{
			"source": "git:github.com/stelmakhdigital/pi-extensions@master",
			"extensions": ["extensions/prompt-snippets/*"]
		}
	]
}
```

Даст меню `alt+s` / `/snippets` и сниппеты из `extensions/prompt-snippets/snippets/`.

### Только bash-guard

```json
{
	"packages": [
		{
			"source": "git:github.com/stelmakhdigital/pi-extensions@master",
			"extensions": ["extensions/bash-guard/*"]
		}
	]
}
```

Даст диалог «Выполнить / Отменить» на рискованные bash-команды, `/bash-guard`,
`/bash-guard:rm` (снять запрет на удаление файлов) и флаги `--bash-guard-disabled` / `--bash-guard-auto-allow`. Зависимость
`shell-quote` ставится автоматически (npm install при установке пакета).

### Только dir-guard

```json
{
	"packages": [
		{
			"source": "git:github.com/stelmakhdigital/pi-extensions@master",
			"extensions": ["extensions/dir-guard/*"]
		}
	]
}
```

Даст жёсткий блок read/write/edit/find/grep/ls/bash вне рабочей директории (CWD) и allowlist'а
(дефолт `$HOME/.pi`, плюс `--dir-guard-allow` и `.dir-guard.json` в CWD),
блок файлов учётных данных сверх allowlist'а, команду `/dir-guard` и флаги
`--dir-guard-disabled` / `--dir-guard-allow` / `--dir-guard-allow-secrets`.
Без зависимостей.

### Только injection-guard

```json
{
	"packages": [
		{
			"source": "git:github.com/stelmakhdigital/pi-extensions@master",
			"extensions": ["extensions/injection-guard/*"]
		}
	]
}
```

Даст маркировку внешних результатов метками `UNTRUSTED`, секцию `<untrusted-content>`
в системном промпте, блок «секрет + сеть» и (в strict) подтверждение опасных
действий после внешнего контента: `/injection-guard`, `/injection-guard:stats`,
флаги `--injection-guard-off` / `--injection-guard-strict`, `.injection-guard.json` в CWD.
Работает вместе с dir-guard (у него общий список секретов, `extensions/secret-paths.ts`),
но не зависит от него. Подробности — [Защита от prompt injection](#защита-от-prompt-injection).

### Только text-guard

```json
{
	"packages": [
		{
			"source": "git:github.com/stelmakhdigital/pi-extensions@master",
			"extensions": ["extensions/text-guard/*"]
		}
	]
}
```

Даст контроль текста модели (write/edit/bash + чат): секция стиля в системном
промпте, режимы off/warn/strict (`/text-guard`, дефолт warn), автофикс
эмодзи/стрелок (`/text-guard:fix`), статистику (`/text-guard:stats`),
настройку через `.text-guard.json` в CWD. Без зависимостей.

### Только ask-user-question

```json
{
	"packages": [
		{
			"source": "git:github.com/stelmakhdigital/pi-extensions@master",
			"extensions": ["extensions/ask-user-question/*"]
		}
	]
}
```

Даст инструмент `ask_user_question`.

### Только sandbox

```json
{
	"packages": [
		{
			"source": "git:github.com/stelmakhdigital/pi-extensions@master",
			"extensions": ["extensions/sandbox/*"]
		}
	]
}
```

Даст пер-командную песочницу для bash-команд агента: уровни `dev`/
`untrusted` (bwrap на Linux, sandbox-exec на macOS), файл-маркер
`.sandbox` в репо для автоматического включения, `/sandbox status|on|test|forget`,
бейдж в футере. Без песочницы команды агента не выполняются (fail-closed),
если уровень включён, но бэкенд недоступен. Windows — только контейнерный
режим (см. `extensions/sandbox/README.md`).

### Только subagents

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

Даст инструменты `spawn_agent` / `agents_list` / `interrupt_agent` / `kill_agent` /
`resume_agent`, команды `/spawn` и `/subagents`, live-виджет подагентов. tmux
не обязателен (`surface: auto`): внутри tmux — видимая панель, вне —
headless-процесс с логом. Детали — в `extensions/subagents/README.md`.

### Только скиллы

Скиллы из пакета ставятся вместе с ним (манифест `package.json` → `pi.skills`).
Вручную — без установки пакета:

```bash
# symlink (копирует при желании — то же самое)
mkdir -p ~/.pi/agent/skills
git clone --depth 1 https://github.com/stelmakhdigital/pi-extensions /tmp/pi-ext
ln -sfn /tmp/pi-ext/skills/session-insights ~/.pi/agent/skills/session-insights
for s in ui-design ui-review polish-loop; do
  ln -sfn "/tmp/pi-ext/skills/$s" ~/.pi/agent/skills/"$s"
done
```

Каждый из backend-review, refactor и repo-audit self-contained, поэтому отдельный symlink install не ломает relative paths.

После установки `/reload` (или перезапуск pi). Браузерные скрипты (`a11y.mjs`,
`perf.mjs`) требуют playwright и chromium в том проекте, который проверяется
(скилл сам печатает команду установки, если пакета нет): `npm i -D playwright &&
npx playwright install chromium`. Скрипт ищет пакет от каталога запуска, поэтому
запускать надо из корня проверяемого проекта. Коды выхода: 0 — чисто, 1 — есть
находки или что-то не проверилось, 2 — неверные аргументы, 3 — playwright не найден,
4 — chromium не запустился; «не проверилось» и «нарушений нет» не смешиваются. В этом репозитории playwright и axe-core уже в devDependencies, поэтому
e2e-проверки скриншотов и diff-а выполняются обычным `npm test`; без chromium они
печатают skip (код выхода 4 — «среды нет», а не «нарушений нет»).

#### Использование

Спросить агента естественным языком — скилл подхватится сам по описанию:

> «Проанализируй мои сессии за 30 дней и предложи улучшения»
> «Посмотри, где я больше всего трачу токены / на каких проектах»
> «Проверь сессии за неделю и дай отчёт по улучшению harness»
> «Какие правила в AGENTS.md не работают и что из них убрать»
> «Сравни промахи edit-fresh до и после вчерашнего коммита»
> «Заведи запись в леджер на эту правку» / «Проверь запись edit-hint-index»

Из фразы важны три вещи, иначе отчёт размытый: окно («за неделю», «с 28 ноября»,
«только сессии после коммита a54d852»), вопрос («где трачу токены», «что убрать из
AGENTS.md», «стоит ли оставлять гвард X») и формат («файлом в .session-insights/»
или «коротко в чат»). Окно по дате коммита самое ценное: оно отсекает сессии,
начатые на старых сборках плагинов.

Агент соберёт digest, выведет рекомендации с обоснованием из данных и создаст в
каталоге текущего проекта:

```
.session-insights/
  report-<YYYYMMDD>.md   # отчёт: находки + рекомендации
  drafts/                # черновики улучшений (SKILL.md, блок AGENTS.md, TS-экстеншен)
```

Черновиками агент не меняет ничего — только создаёт файлы на проверку. Журнал
вмешательств (что поменяли в harness и помогло ли) лежит отдельно и глобально:
`~/.pi/agent/session-insights/ledger.md`.

Ручной запуск без агента (Python 3, без зависимостей):

```bash
S=<путь>/skills/session-insights/scripts

python3 $S/insights.py --since 7d                           # digest: проекты, ошибки, guard против текста
python3 $S/insights.py --since 60d --cwd pi                 # фильтр по проекту
python3 $S/insights.py --errors-only --json                 # JSON
python3 $S/tools.py --since 7d --edit-miss                  # частоты по тулзам + разбор промаха oldText
python3 $S/surface.py --since 7d                            # вес always-on и открытия скиллов
python3 $S/surface.py --add 200                             # сколько стоит правило в 200 символов
python3 $S/probe.py --kind text --pattern 'Could not find'  # одна гипотеза по всем записям
python3 $S/ledger.py list                                   # журнал вмешательств и verdict'ы
python3 $S/ledger.py check --id edit-hint-index --window 14 # промер одной правки

Штатная последовательность: `insights.py` (что вообще происходит), `tools.py`
(чем занят прогон и чем заканчивается ошибка), `surface.py` (сколько стоит
всегда-в-контексте), `probe.py` (проверка одной гипотезы), `ledger.py check`
(промер уже сделанной правки).

Фильтры: `--since/--until 7d|2w|ISO` (`--since` по умолчанию 30d, у `tools.py` — 1d),
`--cwd <подстрока>` (повторяемо), `--min-cost`, `--errors-only`, `--top N`, `--json`, `--window` у `ledger.py check`,
`--all` (включить автоматические сессии — OM-извлечения по умолчанию скрываются),
`--with-subagents` (у `tools.py` дети идут второй таблицей, а не в родительский
счётчик), `--edit-miss`, `--add CHARS`.

Сравнивать сборки нужно по `--started-since <дата коммита>`, а не по `--since`:
`--since` считает окно по последней активности сессии, и в месячную выборку
попадают сессии, начатые на старых guard'ах (так из 96 промахов oldText за месяц
на текущем коде осталось 16). Метку передают с часовым поясом
(`2026-11-28T15:59+05:00`) или в UTC: ISO без пояса читается как UTC, и окно
уезжает на разницу поясов. Дату берут из
`git log -1 --format=%ad --date=iso -- <файл>`.

Вывод неверен, если: выборка меньше десяти вызовов («50% отказов» на двух
вызовах), внутри окна менялась модель (`ledger.py check` на этом основании вернёт
`confounded`; обходить можно только осознанно через `--ignore-model-shift`) или
правка сделана без записи в леджере — тогда это мнение, а не замер.

Digest разделяет повторяющиеся строки промптов на `noise` (логи и вывод команд —
не кандидаты в правила), `rule` (императивные правки) и `fact` (конкретика
проекта), а ошибки инструментов сворачивает в сигнатуры (uuid/hex/числа/пути),
чтобы 40 вариантов одной аварии не выглядели сорока разными проблемами. Тела
скиллов, которые pi разворачивает на `/скилл` в user-сообщение, считаются
отдельно (`skill_injections`) — это цена вызова скилла, а не текст пользователя.
Когда провайдер не отдаёт цены (`cost = 0`), топ сортируется по токенам.

`ledger.py` ведёт `~/.pi/agent/session-insights/ledger.md`: запись заводится до
правки (cue / component / lesson / evidence / confidence), verdict (`helped`,
`hurt`, `no observed effect`, `confounded`, `reverted`) выставляется после замера
частоты pattern'а до и после даты принятия: `ledger.py check --apply`.

Тесты скриптов: `node test/session-insights.test.mjs` (нужен python3; без него — skip).

### Как пользоваться UI-скиллами

Три скилла, различие одно: строить (и чинить), проверять или долго доводить до референса. Скиллы включаются сами по
описанию в задаче; если не подхватились — явно `/skill:ui-design`,
`/skill:ui-review` или `/skill:polish-loop`. Отдельных prompt-сниппетов под них нет: всё, что раньше в них
жило, уже в теле скиллов и в `references/`.

Всё, что раньше было отдельными скиллами, теперь разделы внутри: экраны с данными
и движение — в `ui-design` (`references/data.md`, `references/motion.md`), скорость —
в `ui-review` (`references/perf.md`). Порядок в одном тикете: `ui-design`
(или правка экрана по `references/polish.md`) → `ui-review`; внутри ревью скорость
меряется, если экран тяжёлый или есть жалобы. Само ревью не правит код: список
находок с тяжестями передаётся в `ui-design/references/polish.md`.

Первый запуск в проверяемом проекте (один раз, если playwright там нет):

```bash
npm i -D playwright && npx playwright install chromium
```

Браузерные скрипты ищут playwright от каталога запуска, поэтому запускать нужно
из корня проекта. Коды выхода: `0` чисто, `1` находки или что-то не проверилось,
`2` неверные аргументы, `3` playwright не найден, `4` chromium не запустился.

```bash
S=$HOME/.pi/agent/git/github.com/stelmakhdigital/pi-extensions/skills/ui-review/scripts

node "$S/lint-ui.mjs" src --strict                    # по исходникам, браузер не нужен
node "$S/a11y.mjs" http://localhost:3000 \            # по экрану: axe, контраст, геометрия, скриншоты
  --widths 375,768,1440 --out ui-review/run-1 --wait 800 \
  --click "button.menu,button.new-item"
node "$S/a11y.mjs" http://localhost:3000 --out ui-review/run-2 --baseline ui-review/run-1
node "$S/a11y.mjs" http://localhost:3000 --out ui-review/run-dark --dark --widths 375,768,1440
node "$S/a11y.mjs" http://localhost:3000 --out ui-review/run-rm --reduced-motion --widths 1440
node "$S/perf.mjs" http://localhost:3000 --click "button.menu" --wait 1500
node "$S/perf.mjs" http://localhost:3000 --budget lcp=2500,cls=0.1,inp=200 --strict --json
```

`--baseline` сравнивает кадры с прошлым прогоном побитово и пишет `*-diff.png`;
`--axe ./node_modules/axe-core/axe.min.js` — для офлайна; `file://` годится для
статичного HTML, но там неполная ресурсная статистика и нет TTFB.

Состояния проверяются отдельными прогонами, а не глазами: `--dark` ставит
`color-scheme: dark` (контраст пересчитывается по тёмным цветам, кадры уходят в
`<width>-dark.png`), `--reduced-motion` ловит текст, оставшийся с `opacity: 0`
после отключения анимации (такой прогон валится с exit 1), `--zoom 2` ловит
обрезку при крупном тексте через CSS `zoom`.

В CI: `lint-ui.mjs src --strict` и `a11y.mjs <preview-url> --strict --json` на
каждый push, `perf.mjs <preview-url> --budget ... --strict` с бюджетом от текущих
чисел с запасом 10-15 процентов.

Ложное срабатывание лимта снимается на строку (`// ui-lint-disable <id>`) или на
правило целиком (`--rule-allow <id>`). Найденное правило не отключается «чтобы
не мешало»: в `ui-review` это находка с обоснованием.

Доводка до референса (`polish-loop`) идёт поверх этих двух: тот же `a11y.mjs`
снимает кадры по shot list, `lint-ui.mjs` даёт стартовый бан-лист, `ui-review`
проверяет финал. Скрипты своего каталога:

```bash
P=$HOME/.pi/agent/git/github.com/stelmakhdigital/pi-extensions/skills/polish-loop/scripts

# референсы на диск: режим (экран/целиком) и обрезка длинных страниц выбираются сами
node "$P/refs.mjs" https://example.com/design/1 https://example.com/design/2 \
  --out polish/run-1/refs                              # по умолчанию 1440 и 375 + MANIFEST.md со «берём:»
node "$P/side-by-side.mjs" \
  polish/run-1/refs/01-a-1440.png polish/run-1/rounds/01/1440.png \
  --out polish/run-1/rounds/01/compare.png            # лист для суда: референс и сборка в одной строке
```

### Несколько расширений

Несколько паттернов в одном пакете (или в разных записях пакета — так же):

```json
{
	"packages": [
		{
			"source": "git:github.com/stelmakhdigital/pi-extensions@master",
			"extensions": [
				"extensions/prompt-snippets/*",
				"extensions/bash-guard/*"
			]
		}
	]
}
```

Чтобы вообще ничего из пакета не грузить: `"extensions": []`.
Те же фильтры можно задать в проектном `.pi/settings.json` (`pi config -l`).

> Клон репозитория один на все расширения (живёт в `~/.pi/agent/git/...`),
> различается только то, какие файлы из него загружаются.

## Структура

```
package.json                  # pi-манифест + зависимости (shell-quote)
extensions/
  yolo-mode.ts                # isYolo(): /yolo, PI_YOLO или --yolo в argv
  guard-state.ts              # персистентность режимов guard'ов (<agentDir>/guard-state.json)
  json-store.ts               # readJson / writeJson (tmp + rename)
  secret-paths.ts             # пути учётных данных (dir-guard + injection-guard)
  shell-parse.ts              # разбор bash-команд: токены, сегменты, головы, кандидаты путей
  paths.ts                    # canonical / resolvePath (realpath с шагом вверх)
  untrusted.ts                # «окно недоверия»: флаг внешнего контента в контексте
  sandbox-state.ts            # мост sandbox -> bash-guard: «будет ли команда изолирована»
  scroll-window.ts            # доступная высота терминала + окно строк для попапов
  editor-theme.ts             # тема pi-tui Editor для попапов расширений (одна на всех)
  yolo/
    index.ts                  # флаг --yolo, команда /yolo, авто-доверие проекту, бейдж
  prompt-snippets/
    index.ts                  # расширение
    snippets/                 # сниппеты (по одному .md на правило)
  bash-guard/
    index.ts                  # запрос на рискованный bash + «пол» катастрофических
  dir-guard/
    index.ts                  # блок путей вне CWD и сверх allowlist'а секретов
  edit-fresh/
    index.ts                  # блок edit без свежего read
  text-guard/
    index.ts                  # стиль текста модели, автофикс эмодзи/стрелок
  injection-guard/
    index.ts                  # маркировка UNTRUSTED, блок «секрет + сеть», эскалация
  ask-user-question/
    index.ts
  sandbox/
    index.ts                  # per-command sandbox (bwrap / sandbox-exec)
  gen-speed/
    index.ts                  # бейдж скорости генерации токенов + TTFT (ctx.ui.setStatus)
  toolcall-heal/
    index.ts                  # автоповтор вызова при поломке tool-call парсера сервера (agent_end)
  system-rules/
    index.ts                  # дописка APPEND_SYSTEM.md/AGENTS.md в system prompt (before_agent_start, дедуп по маркеру/наличию файла)
    APPEND_SYSTEM.md          # канонический текст харнесс-правил (первая строка — маркер дедупликации)
    AGENTS.md                 # канонический текст глобальных правил работы (machine-local AGENTS.md приоритетнее)
  session-media-guard/
    index.ts                  # контекстные хуки и append-only context_edit
    media.ts                  # RGB-бюджет PNG/JPEG и временная фильтрация
  subagents/
    index.ts                  # родитель: инструменты, watch, виджет, steer, doctor/list
    child.ts                  # дочернее: agent_done({summary})/agent_ping, снапшоты, сторож parent-pid
    tmux-backend.ts           # поверхность: панель tmux (injectable runner)
    headless-backend.ts       # поверхность: detached-процесс с логом (pid-лайфцикл)
    spawn.ts                  # surface-политика, launch-скрипт, worktree, spawnAgentInternal
    completion.ts             # сайдкары, finishSubagent, реестр recent
    orphans.ts                # след панели и уборщик сирот (pane-only)
    watch.ts                  # чистые политики watchdog (фазы, stall, timeout)
    render.ts                 # виджет футера, отчёты doctor/list
    session.ts                # детерминированные файлы сессий, seed (standalone/lineage/fork)
    agents.ts                 # discovery agent-definitions + frontmatter
    config.ts                 # конфиг: defaults < global < project < env
    handoff.ts                # опциональный переезд pi в tmux (tmux.handoff)
    types.ts                  # MuxBackend, снапшоты, results
    state.ts                  # общее состояние (running/recent/backends), глобальная карта /reload
sandbox/
  Dockerfile                  # pi-контур для недоверенного кода (см. sandbox/README.md)
  README.md
skills/
  backend-review/
    SKILL.md                  # self-contained backend review
  repo-audit/
    SKILL.md                  # canonical whole-repo/diff audit with inline method
  session-insights/
    SKILL.md                  # workflow: digest → рекомендации → отчёт + черновики
    scripts/                  # Python 3 stdlib: sessions.py (библиотека), insights.py (digest),
                              # tools.py (частоты по тулзам), surface.py (вес always-on),
                              # probe.py (одна гипотеза), ledger.py (журнал вмешательств)
  ui-design/
    SKILL.md                  # GATE INTENT (намерение до кода) → референсы → DESIGN.md → вёрстка → самопроверка → правила из правок
    references/anti-patterns.md   # признаки генерации и счётные ограничители
    references/data.md        # экраны с данными: вопрос → тип графика, оси, Intl-форматтеры, вырожденные данные, состояния
    references/motion.md      # движение: ворота по частоте, свойства, кривые и длительности, пружины, хореография, жесты, бюджет кадра
    references/polish.md      # починка существующего экрана: триаж, типы дрейфа, усилить/успокоить/упростить/укрепить
  refactor/
    SKILL.md                  # self-contained behavior-preserving refactor
  ui-review/
    SKILL.md                  # контекст → машинная проверка → рендер → скорость → находки
    references/code.md        # код экранов: стейт, эффекты, ключи списков, формы, цикл рендера, гидрация, вес импортов, токен-дисциплина
    references/checklist.md   # семантика/layout/motion/состояния/данные/локализация/поверхности браузера + эвристики Нильсена
    references/aria-patterns.md   # роли, клавиатура и возврат фокуса у самодельных виджетов
    references/perf.md        # замер → где вес → правки по одной → keep-or-revert → CI-гард
    scripts/
      a11y.mjs                # axe-core, контраст, layout-пробы, скриншоты по ширинам и состояниям (--dark/--reduced-motion/--zoom)
      perf.mjs                # LCP/CLS/INP/TBT, вес по типам, oversized-картинки, бюджет (playwright)
      lint-ui.mjs             # статические правила по исходникам, без браузера и зависимостей (--sarif; токен-дисциплина: no-magic-number/no-hardcoded-color)
      fixtures.mjs            # стандартный набор граничных фикстур (длинные имена, RTL/CJK, суммы, даты, списки 0/1/12/1000)
      sarif.mjs               # сериализация находок в SARIF 2.1.0 (общая для lint-ui.mjs и a11y.mjs)
      png-diff.mjs            # декодер/энкодер PNG и побитовое сравнение кадров, без зависимостей
      browser.mjs             # где искать playwright, chromium и axe-core (общий для браузерных скриптов)
  polish-loop/
    SKILL.md                  # intake → референсы и планка → раунды с судьями → шлюз
    references/intake.md      # вопросы с дефолтами, которые задаются один раз
    references/target-and-bar.md  # как собрать референсы из проекта без MCP, кадры цели, shot list, рубрика и калибровка самооценки
    references/loop-and-critics.md    # раунд, слепой судья и критерии, обратная связь, floor/cap и стоп-условия
    references/rules.md       # активы, бан-лист кластером, цвет, движение, чего планка не касается
    templates/ROUNDS.md       # журнал раундов: кадры, баллы, «мешает +1», правка раунда
    scripts/refs.mjs          # снятие референсов пачкой + MANIFEST.md со «берём:» (playwright)
    scripts/side-by-side.mjs  # лист «референс слева, сборка справа», строка на кадр (playwright)
  debugging/
    SKILL.md                  # диагностика: нет расследования — нет фикса; фазы, одна гипотеза, три неудачных фикса = стоп
  skill-authoring/
    SKILL.md                  # скиллы/сниппеты/правила по TDD: baseline без правила, форма текста по типу провала
  feature-plan/
    SKILL.md                  # план как артефакт решений: шаг = одно действие + Expected, Review Focus, исполнение worker'ами
```

Скиллы грузятся пакетом через манифест `package.json` → `pi.skills`
(каталог `skills/` с папками, содержащими `SKILL.md`).

## Откуда что взялось в UI-скиллах

Правила и механика проверок сверялись с открытыми наборами скиллов; в наш формат
они перенесены своими словами, скопированных файлов в репозитории нет:

- `anthropics/skills` — `frontend-design` (признаки генерации, two-pass «план →
  проверка плана → код», требования к тексту) и `webapp-testing` (сначала
  разведка рендера, потом действия; скрипты как чёрные ящики). Apache-2.0.
- `yashh1323/atelier-ui` — идея статического лимта рядом с браузерной
  проверкой и список правил для `lint-ui.mjs`. MIT.
- `plugin87/ux-ui-agent-skills` — протокол верификации (не называть неизмеренное,
  skip это не pass, «рендер и смотри»), mobile-first как базовый слой, восемь
  состояний, токен по смыслу. MIT.
- `arham777/ui-ux-kit` — счётные ограничители (eyebrow, зигзаги, семейства
  раскладки, одна CTA) и разбор hero-композиций. MIT.
- `addyosmani/agent-skills` — порядок работы с производительностью (measure →
  fix → verify → keep-or-revert, регресс-гард) и разделы про empty/error-состояния.
- `anthropics/skills` повторно (2026-12) — названные значения дефолтов генерации
  как правила лимта: кремовый фон с терракотовым акцентом, почти чёрный с
  кислотным акцентом, стрелка в конце CTA, моноширинный «для данных»
  (`no-cream-clay-palette`, `no-acid-on-near-black`, `no-arrow-cta`,
  `no-mono-data-label`). Apache-2.0.
- `pbakaus/impeccable` — форма выдачи для CI: машинночитаемый отчёт вместо
  текста в терминале, отсюда `--sarif` и стабильные exit-коды. Уровни и тексты
  находок наши. Apache-2.0.
- `emilkowalski/skills` — правки человека как носитель: то, что пользователь
  правил руками, превращается в правила `DESIGN.md` (шаг 6 в `ui-design`), а
  операции «вычистить движение» и «починить дроп-кадры» — отдельные процедуры с
  своим входом. MIT.
- `anthropics/skills` (2026-12) — генератор и оценщик разделены, оценщик слепой
  и по возможности другая модель; критерии Design quality/Originality/Craft/
  Functionality с весом первых двух. Отсюда слепой судья и критерии в `polish-loop`.
- `srobroek/pi-design` — GATE INTENT перед BUILD (намерение и эстетическое
  направление подтверждаются до кода) и design-token-discipline (только
  именованные токены, новые шкалы требуют одобрения). Отсюда GATE INTENT в
  `ui-design` и правила `no-magic-number`/`no-hardcoded-color` в `lint-ui.mjs`.
- `SvaraNova/skills` — формат `references/` со сниппетами (токен-шит, компонент,
  review-чеклист), motion-паттерны и шаблоны графиков без зависимостей.
- `plugin87/ux-ui-agent-skills` дополнительно — конспект ARIA-паттернов
  (`skills/ui-review/references/aria-patterns.md`) по WAI-ARIA Authoring
  Practices. MIT.

Витрины тем (`anthropics/skills` → theme-factory), готовые библиотеки токенов и
чужие on-disk киты в репозиторий не переносились: они завязаны на свой тулинг и
под свой формат, а польза от них — в правилах, которые уже в скиллах.

## Лицензия

MIT.
