# session-media-guard

Защита контекста модели от накопленных PNG/JPEG вложений. Требуется **Pi 1.12+**:
расширение использует хуки `context`, `turn_end` и `agent_before_settle`.

## Что делает

Расширение измеряет RGB-бюджет images как `width × height × 3`. Размеры PNG и JPEG
читаются из бинарных заголовков, а не по длине base64. При превышении лимита из
временной копии сообщений удаляются наиболее старые подходящие image-блоки; на каждое
удалённое изображение добавляется ровно одна метка:

```text
[image omitted from model context]
```

Роли, метаданные, текст, thinking, toolCall, `toolCallId`, custom fields, duplicate
blocks и messages без images сохраняются. Повреждённые или неподдерживаемые images
получают консервативный saturated budget и предупреждение только в UI.

## Конфигурация

Файл `.session-media-guard.json` ищется в `ctx.cwd`:

```json
{
  "limitBytes": 268435456,
  "thresholdPercent": 80,
  "targetPercent": 72.5
}
```

Ключи и значения по умолчанию:

- `limitBytes`: `268435456` bytes (256 MiB);
- `thresholdPercent`: `80` (%); cleanup начинается ровно при 80%;
- `targetPercent`: `72.5` (%), optional; default находится в диапазоне 70–75%.
  Пользовательский target должен быть ниже `thresholdPercent`, иначе он автоматически
  сдвигается вниз, чтобы cleanup не останавливался без удалений.

Переменные окружения переопределяют значения файла:

- `PI_SESSION_MEDIA_GUARD_LIMIT_BYTES` — `limitBytes`;
- `PI_SESSION_MEDIA_GUARD_THRESHOLD_PERCENT` — `thresholdPercent`;
- `PI_SESSION_MEDIA_GUARD_TARGET_PERCENT` — `targetPercent`.

## Текущий промпт

Текущие user/custom prompt отслеживаются через `message_end` текущего run; при
отсутствии lifecycle-данных используется fallback на последний user message и trailing
custom message. Все идентифицируемые prompt текущего run защищены, включая queued
сообщения и continuation после tool results. Images текущего промпта никогда не
удаляются молча. Если сам текущий промпт превышает effective limit, его images
сохраняются, очищаются старые eligible images, а пользователь через UI получает
уведомление уменьшить количество вложений.

## `context_edit` и сохранность сессии

Фильтрация временная и недеструктивная: исходные message entries и PNG files не
перезаписываются. Постоянные изменения представляются только append-only drafts типа
`context_edit` с заменяющим content:

```ts
{
  type: "context_edit",
  targetId,
  replacement: { content }
}
```

Drafts возвращаются через `turn_end` или `agent_before_settle`. При применении Pi
дописывает edit entries в JSONL; исходные raw message entries остаются доступными для
проверки, а файлы изображений не меняются. Разрешено только добавление edit entries,
а не перезапись исходной сессии. Context-hook-only запуск оставляет JSONL побайтово
неизменным.

## HTTP 400 и повторы

Media HTTP 400 распознаётся только через assistant `errorMessage`; provider response
body не читается. Расширение **не инициирует retries** и не запрашивает `continue: true`
или новый model turn после HTTP 400. После matching error старый eligible image
очищается и для следующего context, а пользователь получает уведомление. Уведомления
отправляются только через `ctx.ui.notify` при `ctx.hasUI`.
