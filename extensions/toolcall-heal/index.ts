/**
 * toolcall-heal: самовылечивание вызовов инструментов, которые испортил
 * сервер модели (vLLM-подобные tool-call парсеры), а не модель и не харнесс.
 *
 * Два наблюдаемых режима поломки (инцидент 29.12, Qwen3.8-Flash-Next на vLLM):
 * 1. стрим обрывается SSE-ошибкой парсера («Tool name at finish differs from
 *    the streamed call») — харнесс пишет stopReason=error, вызов не исполняется,
 *    ход молча останавливается; pi не ретраит такие сообщения (строка не входит
 *    в его RETRYABLE_PROVIDER_ERROR_PATTERN);
 * 2. разметка вызова (`<function=...><parameter=...>`) утекает в текст ответа —
 *    пользователь видит голый `<tool_call>` вместо интерактивного окна.
 *
 * Механика: на agent_end последний ассистент-ответ проверяется на эти два
 * признака; при совпадении в сессию вкладывается custom-сообщение с указанием
 * повторить вызов структурно (followUp + triggerTurn — новый ход сразу, как
 * только цикл освободится). Подряд не более MAX_RECOVERIES попыток, счётчик
 * сбрасывается любым здоровым ходом — иначе зацикливание на упорно ломаном
 * сервере.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";

const MAX_RECOVERIES = 2;
// Ошибка стрим-парсера инструментов: имя/аргументы вызова на finish разошлись
// со стримившимися. Формулировки vLLM и форков + общий корень «malformed tool call».
const PARSER_ERROR = /differs from the streamed call|malformed tool call|failed to parse tool call/i;
// Разметка вызова текстом: парсер не отрезал её от ответа.
const LEAKED_MARKUP = /<\/?\s*tool_call\s*>|<function=[\w.\-]+>/i;

const NOTE =
	"toolcall-heal: the previous response's tool call never executed — the model server's tool-call parser corrupted it " +
	"(mid-stream parser error or leaked call markup). Re-issue the intended tool call now as a structured tool call. " +
	"Do not repeat the text you already output. If that call is no longer needed, continue without it.";

export default function (pi: ExtensionAPI) {
	let recoveries = 0;

	// Счётчик попыток — на сессию: новая сессия обязана стартовать с включённым
	// самолечением, а не с выключенным после двух неудач прежней.
	pi.on("session_start", async () => {
		recoveries = 0;
	});

	pi.on("agent_end", async (event, ctx) => {
		const messages = ((event as { messages?: unknown[] }).messages ?? []) as AssistantMessage[];
		// Проверяем ПОСЛЕДНЕЕ assistant-сообщение хода (как обещано в README):
		// «сдохшее» сообщение, после которого есть ответ, — ход уже вылечился сам,
		// повтор вызова был бы ложным heal.
		const last = [...messages].reverse().find((m) => m && m.role === "assistant");
		let corrupt: string | null = null;
		if (last) {
			if (last.stopReason === "error" && last.errorMessage && PARSER_ERROR.test(last.errorMessage)) {
				corrupt = last.errorMessage;
			} else if (last.stopReason === "stop") {
				const blocks = last.content ?? [];
				if (!blocks.some((b) => b.type === "toolCall")) {
					// реального вызова не было — иначе ломать нечего
					const text = blocks.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");
					if (LEAKED_MARKUP.test(text)) corrupt = "leaked tool-call markup";
				}
			}
		}
		if (!corrupt) {
			recoveries = 0;
			return;
		}
		if (recoveries >= MAX_RECOVERIES) return; // сервер упорно ломает — не крутим бесконечно
		recoveries++;
		ctx.ui.notify(
			`toolcall-heal: вызов инструмента испорчен сервером (${corrupt.slice(0, 60)}) — повторяю ${recoveries}/${MAX_RECOVERIES}`,
			"warning",
		);
		await pi.sendMessage(
			{ customType: "toolcall-heal", content: NOTE, display: true },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	});
}
