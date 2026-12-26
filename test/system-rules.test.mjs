/**
 * system-rules: дописывает пакетные APPEND_SYSTEM.md и AGENTS.md в system
 * prompt хода; machine-local носители (файлы в agentDir) имеют приоритет и не
 * удваиваются.
 *
 * Agent dir изолируется PI_CODING_AGENT_DIR на каждую проверку: иначе тест
 * зависит от того, есть ли ~/.pi/agent/AGENTS.md на машине, и падает на
 * свежем CI.
 *
 * Запуск: node test/system-rules.test.mjs
 */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const systemRules = jiti("../extensions/system-rules/index.ts");

const results = [];
async function check(name, fn) {
	const dir = join(tmpdir(), `pi-sysrules-test-${process.pid}-${results.length}`);
	const prev = process.env.PI_CODING_AGENT_DIR;
	mkdirSync(dir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		await fn(dir);
		results.push(`ok   ${name}`);
	} catch (e) {
		results.push(`FAIL ${name}: ${e?.message ?? e}`);
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
}

const read = (name) => readFileSync(
	fileURLToPath(new URL(`../extensions/system-rules/${name}`, import.meta.url)),
	"utf8",
).trim();
const appendText = read("APPEND_SYSTEM.md");
const agentsText = read("AGENTS.md");

function load(opts = {}) {
	const handlers = {};
	const api = {
		on: (event, fn) => { handlers[event] = fn; },
		registerCommand: () => {},
		...(opts.noFlags ? {} : {
			registerFlag: () => {},
			getFlag: (name) => (name === "system-rules-disabled" ? !!opts.disabled : undefined),
		}),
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

await check("пустой agentDir — дописаны оба текста, APPEND перед AGENTS", async () => {
	const res = await load()(event("BASE"));
	if (!res?.systemPrompt?.startsWith("BASE\n\n")) throw new Error("нет дописки после BASE");
	const iA = res.systemPrompt.indexOf(appendText);
	const iG = res.systemPrompt.indexOf(agentsText);
	if (iA < 0 || iG < 0) throw new Error("дописан не один из текстов");
	if (!res.systemPrompt.endsWith(agentsText) || iA > iG) throw new Error("порядок дописок нарушен");
});

await check("machine-local AGENTS.md есть — пакетный AGENTS не дописываем, APPEND дописываем", async (dir) => {
	const { writeFileSync } = await import("node:fs");
	writeFileSync(join(dir, "AGENTS.md"), "# Свои правила\n");
	const res = await load()(event("BASE"));
	if (!res?.systemPrompt?.endsWith(appendText)) throw new Error("APPEND не дописан");
	if (res.systemPrompt.includes(agentsText)) throw new Error("пакетный AGENTS наложился поверх machine-local");
});

await check("оба маркера уже в промпте (machine-local APPEND подхвачен) — не дублируем", async (dir) => {
	const { writeFileSync } = await import("node:fs");
	writeFileSync(join(dir, "AGENTS.md"), "# Свои правила\n");
	const res = await load()(event(`BASE\n\n${appendText}`));
	if (res !== undefined) throw new Error("вернул замену поверх уже присутствующих правил");
});

await check("флаг --system-rules-disabled — расширение молчит", async () => {
	if (load({ disabled: true }) !== undefined) throw new Error("хендлер зарегистрирован при выключенном флаге");
});

await check("хост без флагов — правила работают", async () => {
	const handler = load({ noFlags: true });
	if (!handler) throw new Error("хендлер не зарегистрирован на хосте без флагов");
	const res = await handler(event("BASE"));
	if (!res?.systemPrompt?.includes(appendText) || !res.systemPrompt.includes(agentsText)) {
		throw new Error("правила не дописаны");
	}
});

const failed = results.filter((r) => r.startsWith("FAIL"));
for (const r of results) console.log(r);
if (failed.length) {
	console.log(`\n${failed.length} из ${results.length} не прошли`);
	process.exit(1);
}
console.log(`\nвсе проверки прошли (${results.length})`);
