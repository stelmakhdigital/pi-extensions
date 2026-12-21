/**
 * Smoke для toolcall-heal: детекция двух режимов поломки tool-call на
 * ассистент-сообщениях agent_end и повтор вызова через sendMessage.
 * Запуск: node test/toolcall-heal.test.mjs
 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createJiti } from "jiti";

const here = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url);
const factory = jiti(join(here, "../extensions/toolcall-heal/index.ts"));

const results = [];
async function check(name, fn) {
	try {
		await fn();
		results.push(`ok   ${name}`);
	} catch (e) {
		results.push(`FAIL ${name}: ${e?.message ?? e}`);
	}
}
function assert(cond, msg) {
	if (!cond) throw new Error(msg);
}

function makeHarness() {
	const handlers = {};
	const sent = [];
	const notified = [];
	const pi = {
		on: (event, fn) => {
			handlers[event] = fn;
		},
		sendMessage: async (message, options) => {
			sent.push({ message, options });
		},
	};
	const ctx = { ui: { notify: (m, level) => notified.push({ m, level }) } };
	factory.default(pi);
	return {
		sent,
		notified,
		start: async () => {
			await handlers.session_start({ type: "session_start", reason: "new" }, ctx);
		},
		end: async (messages) => {
			await handlers.agent_end({ type: "agent_end", messages }, ctx);
		},
	};
}

const errAssist = (errorMessage) => ({
	role: "assistant",
	stopReason: "error",
	errorMessage,
	content: [{ type: "toolCall", id: "c1", name: "ask_user_question", arguments: {} }],
});
const stopAssist = (text, withCall = false) => ({
	role: "assistant",
	stopReason: "stop",
	content: [
		{ type: "text", text },
		...(withCall ? [{ type: "toolCall", id: "c1", name: "ask_user_question", arguments: {} }] : []),
	],
});
const healthy = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "готово" }] };

async function main() {
	await check("парсер-ошибка на finish -> повтор", async () => {
		const h = makeHarness();
		await h.end([errAssist("Tool name at finish differs from the streamed call")]);
		assert(h.sent.length === 1, "ожидался один sendMessage");
		assert(h.sent[0].message.customType === "toolcall-heal", "customType");
		assert(h.sent[0].options.triggerTurn === true && h.sent[0].options.deliverAs === "followUp", "опции доставки");
	});

	await check("утёкшая разметка вызова -> повтор", async () => {
		const h = makeHarness();
		await h.end([stopAssist("Резюме.\n<tool_call>\n<function=ask_user_question>\n</tool_call>")]);
		assert(h.sent.length === 1, "ожидался один sendMessage");
	});

	await check("разметка рядом с реальным вызовом -> молчим", async () => {
		const h = makeHarness();
		await h.end([stopAssist("вот пример: <tool_call>", true)]);
		assert(h.sent.length === 0, "повтор не нужен, вызов был");
	});

	await check("чужая ошибка не ретраится", async () => {
		const h = makeHarness();
		await h.end([errAssist("context overflow")]);
		assert(h.sent.length === 0, "нет совпадения с паттерном парсера");
	});

	await check("не более 2 повторов подряд, сброс на здоровом ходе", async () => {
		const h = makeHarness();
		await h.end([errAssist("malformed tool call")]);
		await h.end([errAssist("malformed tool call")]);
		await h.end([errAssist("malformed tool call")]);
		assert(h.sent.length === 2, `максимум 2 повтора, получились ${h.sent.length}`);
		await h.end([healthy]);
		await h.end([errAssist("malformed tool call")]);
		assert(h.sent.length === 3, "после здорового хода бюджет восстановлен");
	});

	await check("ход с испорченным сообщением и здоровым финалом — heal НЕ срабатывает", async () => {
		const h = makeHarness();
		await h.end([errAssist("Tool name at finish differs from the streamed call"), healthy]);
		assert(h.sent.length === 0, "последнее сообщение здоровое — повтора быть не должно, sent=" + h.sent.length);
	});

	await check("session_start{new} сбрасывает бюджет: новая сессия лечится заново", async () => {
		const h = makeHarness();
		await h.end([errAssist("malformed tool call")]);
		await h.end([errAssist("malformed tool call")]);
		await h.end([errAssist("malformed tool call")]); // бюджет исчерпан — тишина
		assert(h.sent.length === 2, `до сброса два повтора, sent=${h.sent.length}`);
		await h.start();
		await h.end([errAssist("malformed tool call")]);
		assert(h.sent.length === 3, "после session_start heal обязан вернуться, sent=" + h.sent.length);
	});

	console.log(results.join("\n"));
	if (results.some((r) => r.startsWith("FAIL"))) process.exit(1);
}
main();
