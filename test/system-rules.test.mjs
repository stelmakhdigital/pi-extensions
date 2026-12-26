/**
 * system-rules: дописывает APPEND_SYSTEM.md репозитория в system prompt хода
 * и не дублирует, когда pi уже подхватил machine-local APPEND_SYSTEM.md.
 *
 * Запуск: node test/system-rules.test.mjs
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const systemRules = jiti("../extensions/system-rules/index.ts");

const results = [];
async function check(name, fn) {
	try {
		await fn();
		results.push(`ok   ${name}`);
	} catch (e) {
		results.push(`FAIL ${name}: ${e?.message ?? e}`);
	}
}

const rulesText = readFileSync(
	fileURLToPath(new URL("../extensions/system-rules/APPEND_SYSTEM.md", import.meta.url)),
	"utf8",
).trim();

function load() {
	const handlers = {};
	const api = {
		on: (event, fn) => { handlers[event] = fn; },
		registerCommand: () => {},
		registerFlag: () => {},
		getFlag: (name) => (name === "system-rules-disabled" ? false : undefined),
	};
	const mod = systemRules.default ?? systemRules;
	mod(api);
	return handlers["before_agent_start"];
}

const event = (systemPrompt) => ({
	type: "before_agent_start",
	messageType: "user",
	prompt: "test",
	systemPrompt,
	systemPromptOptions: {},
});

await check("чистый промпт — правила дописаны в конец", async () => {
	const handler = load();
	const res = await handler(event("BASE"));
	if (!res?.systemPrompt?.startsWith("BASE\n\n")) throw new Error("нет дописки после BASE");
	if (!res.systemPrompt.endsWith(rulesText)) throw new Error("дописан не тот текст");
});

await check("маркер уже в промпте (machine-local файл подхвачен) — не дублируем", async () => {
	const handler = load();
	const res = await handler(event(`BASE\n\n${rulesText}`));
	if (res !== undefined) throw new Error("вернул замену поверх уже присутствующих правил");
});

await check("флаг --system-rules-disabled — расширение молчит", async () => {
	const handlers = {};
	const api = {
		on: (event, fn) => { handlers[event] = fn; },
		registerCommand: () => {},
		registerFlag: () => {},
		getFlag: (name) => (name === "system-rules-disabled" ? true : undefined),
	};
	const mod = systemRules.default ?? systemRules;
	mod(api);
	if (handlers["before_agent_start"]) throw new Error("хендлер зарегистрирован при выключенном флаге");
});

await check("хост без флагов (getFlag не функция) — правила работают", async () => {
	const handlers = {};
	const api = {
		on: (event, fn) => { handlers[event] = fn; },
		registerCommand: () => {},
	};
	const mod = systemRules.default ?? systemRules;
	mod(api);
	const handler = handlers["before_agent_start"];
	if (!handler) throw new Error("хендлер не зарегистрирован на хосте без флагов");
	const res = await handler(event("BASE"));
	if (!res?.systemPrompt?.endsWith(rulesText)) throw new Error("правила не дописаны");
});

const failed = results.filter((r) => r.startsWith("FAIL"));
for (const r of results) console.log(r);
if (failed.length) {
	console.log(`\n${failed.length} из ${results.length} не прошли`);
	process.exit(1);
}
console.log(`\nвсе проверки прошли (${results.length})`);
