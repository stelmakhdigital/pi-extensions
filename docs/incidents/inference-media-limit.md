# Separate incident / Отдельный инцидент: inference media limit

Running inference image использовала лимит **256 MiB (268435456 bytes)**, хотя
source variant был **1 GiB (1073741824 bytes)**.

Это отдельный инцидент **вне расширения `session-media-guard`** (outside the extension).
Запись **не является заявлением о server fix** и не утверждает, что серверный лимит
исправлен. Расширение не меняет inference image или серверную конфигурацию; server-side
fix здесь не реализуется и не доказывается.
