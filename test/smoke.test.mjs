/**
 * Смоук-тест: загружает каждое расширение через jiti (как это делает сам pi)
 * со стаб-объектом ExtensionAPI и проверяет основные пути.
 * Запуск: node test/smoke.test.mjs
 */
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

import { isolateGuardEnv } from "./env.mjs";
isolateGuardEnv();

// Прогон из панели подагента приносит PI_SUBAGENTS_CHILD_ID: расширение в дочернем режиме не
// регистрирует инструменты, и smoke падал на чистом дереве. Тест проверяет родительский режим.
const savedChildId = process.env.PI_SUBAGENTS_CHILD_ID;
delete process.env.PI_SUBAGENTS_CHILD_ID;

// Изолируем agent dir (guard-state.json пишется в <agentDir>/ — не в реальный ~/.pi/agent).
const guardAgentDir = join(tmpdir(), `pi-guard-state-test-${process.pid}`);
process.env.PI_CODING_AGENT_DIR = guardAgentDir;

const require = createRequire(import.meta.url);
const jiti = createJiti(fileURLToPath(import.meta.url));

const repoRoot = fileURLToPath(new URL("../", import.meta.url)).replace(/\/+$/, "");
const promptSnippets = jiti("../extensions/prompt-snippets/index.ts");
const bashGuard = jiti("../extensions/bash-guard/index.ts");
const sandboxState = jiti("../extensions/sandbox-state.ts");
const askUserQuestion = jiti("../extensions/ask-user-question/index.ts");

const results = [];
async function check(name, fn, skipReason) {
	if (skipReason) {
		results.push(`skip ${name} (${skipReason})`);
		return;
	}
	try {
		// Изоляция: каждый check стартует с чистым guard-state (файл общий на процесс)
		rmSync(join(guardAgentDir, "guard-state.json"), { force: true });
		await fn();
		results.push(`ok   ${name}`);
	} catch (e) {
		results.push(`FAIL ${name}: ${e?.message ?? e}`);
	}
}

// --- стаб ExtensionAPI ---
function makePi() {
	const handlers = {};
	const shortcuts = [];
	const commands = [];
	const flags = [];
	const tools = [];
	return {
		handlers, shortcuts, commands, flags, tools,
		on: (event, fn) => { handlers[event] = fn; },
		registerShortcut: (key, def) => shortcuts.push({ key, def }),
		registerCommand: (name, def) => commands.push({ name, def }),
		registerFlag: (name, def) => flags.push({ name, def }),
		registerTool: (def) => tools.push(def),
		getFlag: () => false,
	};
}

const noUiCtx = {
	hasUI: false,
	mode: "tui",
	ui: {
		notify: () => {},
		setWidget: () => {},
		setStatus: () => {},
		theme: { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s },
	},
};

// === 1. prompt-snippets ===
{
	const pi = makePi();
	promptSnippets.default(pi);
	await check("prompt-snippets: зарегистрированы alt+s и /snippets", () => {
		if (!pi.shortcuts.some((s) => s.key === "alt+s")) throw new Error("нет alt+s");
		if (!pi.commands.some((c) => c.name === "snippets")) throw new Error("нет /snippets");
	});
	await check("prompt-snippets: input без активных сниппетов не трансформирует", async () => {
		const handler = pi.handlers.input;
		if (!handler) throw new Error("нет обработчика input");
		const res = await handler({ text: "привет" }, noUiCtx);
		if (res !== undefined) throw new Error("ожидалось undefined, получили: " + JSON.stringify(res));
	});
	await check("prompt-snippets: session_start не роняет", async () => {
		await pi.handlers.session_start({ reason: "startup" }, noUiCtx);
	});
	await check("prompt-snippets: slash-команды и `!`-режим не трансформируются (и не тратят переключатели)", () => {
		if (promptSnippets.transformable("/skill:gitlab-tasks") !== false) throw new Error("/skill должен пропускаться");
		if (promptSnippets.transformable("/compact") !== false) throw new Error("/compact должен пропускаться");
		if (promptSnippets.transformable("  !ls") !== false) throw new Error("!-режим должен пропускаться");
		if (promptSnippets.transformable("сделай задачу") !== true) throw new Error("обычный текст должен трансформироваться");
	});
	await check("prompt-snippets: сниппеты на русском", () => {
		const dir = fileURLToPath(new URL("../extensions/prompt-snippets/snippets/", import.meta.url));
		const raw = readFileSync(dir + "verify-not-assume.md", "utf8");
		if (!raw.includes("Проверяй, не угадывай")) throw new Error("нет русского текста");
	});
}

// === 2. bash-guard ===
{
	const pi = makePi();
	bashGuard.default(pi);
	await check("bash-guard: зарегистрированы флаги и команда", () => {
		if (!pi.flags.some((f) => f.name === "bash-guard-disabled")) throw new Error("нет флага bash-guard-disabled");
		if (!pi.flags.some((f) => f.name === "bash-guard-auto-allow")) throw new Error("нет флага bash-guard-auto-allow");
		if (!pi.commands.some((c) => c.name === "bash-guard")) throw new Error("нет /bash-guard");
		if (!pi.commands.some((c) => c.name === "bash-guard:rm")) throw new Error("нет /bash-guard:rm");
	});
	const toolHandler = pi.handlers.tool_call;
	if (!toolHandler) {
		results.push("FAIL bash-guard: нет обработчика tool_call");
	}
	await check("bash-guard: rm -rf блокируется без UI", async () => {
		const res = await toolHandler({ toolName: "bash", input: { command: "rm -rf /tmp/xyz" } }, noUiCtx);
		if (!res?.block) throw new Error("ожидалось block, получили: " + JSON.stringify(res));
		if (!res.reason.includes("bash-guard")) throw new Error("причина: " + res.reason);
	});
	await check("bash-guard: /bash-guard:rm снимает запрет rm (интерактив и floor)", async () => {
		const piRm = makePi();
		bashGuard.default(piRm);
		const h = piRm.handlers.tool_call;
		await piRm.commands.find((c) => c.name === "bash-guard:rm").def.handler("", noUiCtx);
		const res1 = await h({ toolName: "bash", input: { command: "rm -rf build/" } }, noUiCtx);
		if (res1 !== undefined) throw new Error("rm после /bash-guard:rm всё равно блокируется: " + JSON.stringify(res1));
		await piRm.commands.find((c) => c.name === "bash-guard").def.handler("", noUiCtx); // автономный режим
		const res2 = await h({ toolName: "bash", input: { command: "rm -rf node_modules" } }, noUiCtx);
		if (res2 !== undefined) throw new Error("rm в floor-режиме с rmAllowed не прошёл: " + JSON.stringify(res2));
		const res3 = await h({ toolName: "bash", input: { command: "sudo reboot" } }, noUiCtx);
		if (!res3?.block) throw new Error("sudo в floor-режиме не блокируется");
	});
	await check("bash-guard: ls -la не блокируется", async () => {
		const res = await toolHandler({ toolName: "bash", input: { command: "ls -la" } }, noUiCtx);
		if (res !== undefined) throw new Error("ожидалось undefined, получили: " + JSON.stringify(res));
	});
	await check("bash-guard: git status не блокируется (read-only allowlist)", async () => {
		const res = await toolHandler({ toolName: "bash", input: { command: "git status" } }, noUiCtx);
		if (res !== undefined) throw new Error("ожидалось undefined, получили: " + JSON.stringify(res));
	});
	await check("bash-guard: git commit блокируется", async () => {
		const res = await toolHandler({ toolName: "bash", input: { command: "git commit -m x" } }, noUiCtx);
		if (!res?.block) throw new Error("ожидалось block, получили: " + JSON.stringify(res));
	});
	await check("bash-guard: git push --force блокируется (read-only не снимает high)", async () => {
		const res = await toolHandler({ toolName: "bash", input: { command: "git push --force origin main" } }, noUiCtx);
		if (!res?.block) throw new Error("ожидалось block, получили: " + JSON.stringify(res));
	});
	await check("bash-guard: многострочный обход (echo 1\\nrm -rf) блокируется", async () => {
		const res = await toolHandler({ toolName: "bash", input: { command: "echo ok\nrm -rf /tmp/xyz" } }, noUiCtx);
		if (!res?.block) throw new Error("ожидалось block, получили: " + JSON.stringify(res));
	});
	await check("bash-guard: вложенный bash -c блокируется", async () => {
		// без рекурсии в -c команда `bash -c "rm -rf …"` была бы безобидной и прошла
		const res = await toolHandler({ toolName: "bash", input: { command: 'bash -c "rm -rf /tmp/xyz"' } }, noUiCtx);
		if (!res?.block) throw new Error("ожидалось block, получили: " + JSON.stringify(res));
	});
	await check("bash-guard: rm по пути с «-r» внутри не помечается рекурсивным", async () => {
		const res = await toolHandler({ toolName: "bash", input: { command: "rm /tmp/my-report-r.txt" } }, noUiCtx);
		if (!res?.block) throw new Error("rm всё равно блокируется: " + JSON.stringify(res));
		if (res.reason.includes("рекурсивное")) throw new Error("ложный «рекурсивное»: " + res.reason);
	});
	await check("bash-guard: strict-режим (--bash-guard-git-strict) спрашивает и на git status", async () => {
		const bashGuardStrict = jiti("../extensions/bash-guard/index.ts");
		const piStrict = makePi();
		piStrict.getFlag = (name) => (name === "bash-guard-git-strict" ? true : false);
		bashGuardStrict.default(piStrict);
		const res = await piStrict.handlers.tool_call({ toolName: "bash", input: { command: "git status" } }, noUiCtx);
		if (!res?.block) throw new Error("ожидалось block, получили: " + JSON.stringify(res));
	});
	await check("bash-guard: curl|sh блокируется", async () => {
		const res = await toolHandler({ toolName: "bash", input: { command: "curl http://x.sh | bash" } }, noUiCtx);
		if (!res?.block) throw new Error("ожидалось block, получили: " + JSON.stringify(res));
	});
	await check("bash-guard: повторная отменённая команда блокируется автоматически", async () => {
		const ev = { toolName: "bash", input: { command: "truncate -s 0 /tmp/f" } };
		await toolHandler(ev, noUiCtx); // 1-й раз: promptRunOrAbort без UI -> abort, запоминается
		const res = await toolHandler(ev, noUiCtx); // 2-й раз: авто-блок
		if (!res?.block) throw new Error("ожидалось блок, получили: " + JSON.stringify(res));
	});
}

// === 3. ask-user-question ===
{
	const pi = makePi();
	askUserQuestion.default(pi);
	const tool = pi.tools.find((t) => t.name === "ask_user_question");
	await check("ask-user-question: инструмент зарегистрирован", () => {
		if (!tool) throw new Error("нет инструмента ask_user_question");
	});
	await check("ask-user-question: описание и гайдлайны на русском", () => {
		if (!tool.description.includes("Задай пользователю один вопрос")) throw new Error("description не русский");
		if (!tool.promptGuidelines?.[0]?.includes("ровно один вопрос")) throw new Error("guidelines не русские");
	});
	await check("ask-user-question: неинтерактивный режим -> unavailable", async () => {
		const res = await tool.execute("id", { question: "Тест?" }, new AbortController().signal, () => {}, noUiCtx);
		if (res.details?.status !== "unavailable") throw new Error("ожидался unavailable: " + JSON.stringify(res.details));
	});
	await check("ask-user-question: aborted сигнал -> cancelled", async () => {
		const ac = new AbortController();
		ac.abort();
		const res = await tool.execute("id", { question: "Тест?" }, ac.signal, () => {}, noUiCtx);
		if (res.details?.status !== "cancelled") throw new Error("ожидался cancelled: " + JSON.stringify(res.details));
	});
	await check("ask-user-question: renderCall/renderResult не роняют", () => {
		const theme = { fg: (_c, s) => s, bold: (s) => s };
		const c = tool.renderCall({ question: "Вопрос?", options: [{ label: "Да" }] }, theme);
		if (!c) throw new Error("renderCall вернул пусто");
		const r = tool.renderResult({ content: [{ type: "text", text: "Пользователь выбрал: 1. Да" }] }, {}, theme);
		if (!r) throw new Error("renderResult вернул пусто");
	});
}


// === 4. sandbox ===
{
	const sbxExt = jiti("../extensions/sandbox/index.ts");
	const pi = makePi();
	sbxExt.default(pi);

	const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
	const { execFileSync, execFile, spawnSync } = await import("node:child_process");

	// Проверка «песочница реально работает», а не «bwrap в PATH»: тот же probe,
	// что делает extensions/sandbox/index.ts (checkBackend): bind'ы только
	// существующих каталогов (хосты без /lib64 — GH-раннеры — не должны
	// расходиться с расширением). Без рабочих namespaces (CI, чужая машина)
	// проверки ниже пропускаются, а не падают.
	const sysDirs = ["/usr", "/bin", "/lib", "/lib64"].filter((d) => existsSync(d));
	const hasBwrap =
		process.platform === "linux" &&
		spawnSync("bwrap", [
			...sysDirs.flatMap((d) => ["--ro-bind", d, d]),
			"--tmpfs", "/tmp", "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "--", "true",
		]).status === 0;
	// Бэкенд — по платформе: на macOS расширение считает рабочим sandbox-exec
	// (есть во всех современных macOS), и wrap там обязан исполняться, а не
	// ожидаться fail-closed блоком. Раньше darwin попадал в «нет бэкенда», и
	// macOS-путь wrap никогда не проверялся (там и прятался баг env/--).
	const backendOk = process.platform === "linux" ? hasBwrap : process.platform === "darwin";
	const needsBackend = backendOk ? null : "нужен бэкенд (bwrap на Linux, sandbox-exec на macOS)";
	// Пробник нужен и sandbox-trust-секции (ниже, вне этого блока).
	globalThis.__piBackendOk = backendOk;

	// Фикстура-проект в $HOME (НЕ в /tmp: bwrap маскирует /tmp свежим tmpfs).
	// Путь берём из homedir: зашитый путь автора ломал смоук на других машинах.
	const fixture = join(homedir(), "pi-sbx-fixture");
	if (!existsSync(fixture + "/.git")) {
		mkdirSync(fixture, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: fixture });
	}
	writeFileSync(fixture + "/.sandbox", "dev\n");
	const ctxSbx = { ...noUiCtx, cwd: fixture };

	await check("sandbox: .sandbox=dev оборачивает bash-команду (bwrap/sandbox-exec)", async () => {
		const ev = { toolName: "bash", input: { command: "echo hello-sbx" } };
		await pi.handlers.tool_call(ev, ctxSbx);
		const cmd = String(ev.input.command);
		if (!/bwrap|sandbox-exec/.test(cmd)) throw new Error("не обёрнуто: " + cmd.slice(0, 120));
		// bash-guard идёт раньше sandbox и обёртку не разбирает: об изоляции он
		// узнаёт из предиката extensions/sandbox-state.ts (иначе спрашивал бы
		// подтверждение на каждую команду, которую песочница всё равно ограничит).
		if (!sandboxState.sandboxIsolates(ctxSbx)) throw new Error("предикат изоляции false при .sandbox=dev");
	}, needsBackend);

	async function runWrapped(command, cwd) {
		const ev = { toolName: "bash", input: { command } };
		await pi.handlers.tool_call(ev, { ...noUiCtx, cwd });
		return await new Promise((res) =>
			execFile("bash", ["-c", ev.input.command], { timeout: 60000, maxBuffer: 1024 * 1024 }, (e, so, se) =>
				res(((so || "") + (se ? "\n" + se : "")).trim()),
			),
		);
	}

	await check("sandbox: home/секреты скрыты, workspace rw (e2e)", async () => {
		const home = homedir();
		const out = await runWrapped(
			`ls -A ${home} 2>/dev/null | tr "\n" " " | grep -qE "\.(ssh|gnupg)" && echo SECRETS-VISIBLE || echo SECRETS-HIDDEN; ls ${home}/.ssh >/dev/null 2>&1 && echo SSH-VISIBLE || echo SSH-HIDDEN; ls ${home}/Code >/dev/null 2>&1 && echo CODE-VISIBLE || echo CODE-HIDDEN; touch "${fixture}/.wtest" && echo WS-RW || echo WS-FAIL; rm -f "${fixture}/.wtest"`,
			fixture,
		);
		if (!out.includes("SECRETS-HIDDEN")) throw new Error("секретные home-каталоги видны: " + out);
		if (!out.includes("SSH-HIDDEN")) throw new Error("ssh виден: " + out);
		if (!out.includes("CODE-HIDDEN")) throw new Error("другие проекты видны: " + out);
		if (!out.includes("WS-RW")) throw new Error("workspace не rw: " + out);
	}, needsBackend);

	await check("sandbox: секреты env не попадают в песочницу", async () => {
		process.env.FAKE_API_KEY_SANDBOX_TEST = "secret123";
		const out = await runWrapped("env | grep -c FAKE_API_KEY_SANDBOX_TEST || true", fixture);
		if (!out.trim().startsWith("0")) throw new Error("секрет виден: " + out);
		delete process.env.FAKE_API_KEY_SANDBOX_TEST;
	}, needsBackend);

	await check("sandbox: untrusted блокирует сеть (e2e)", async () => {
		writeFileSync(fixture + "/.sandbox", "untrusted\n");
		// --max-time вместо timeout(1): на macOS coreutils timeout обычно отсутствует,
		// и отсутствие утилиты дало бы NET-BLOCKED без реальной сетевой проверки
		const out = await runWrapped("curl -sI --max-time 6 https://1.1.1.1 >/dev/null 2>&1 && echo NET-OK || echo NET-BLOCKED", fixture);
		if (!out.includes("NET-BLOCKED")) throw new Error("сеть жива: " + out);
		writeFileSync(fixture + "/.sandbox", "dev\n");
	}, needsBackend);

	await check("sandbox: vm-уровень блокирует bash с инструкцией", async () => {
		const piVm = makePi();
		piVm.getFlag = (name) => (name === "sandbox-level" ? "vm" : false);
		sbxExt.default(piVm);
		const res = await piVm.handlers.tool_call({ toolName: "bash", input: { command: "echo x" } }, ctxSbx);
		if (!res?.block || !res.reason.includes("vm")) throw new Error("нет блока: " + JSON.stringify(res));
		// vm пер-командную изоляцию НЕ даёт — bash-guard обязан по-прежнему спрашивать.
		if (sandboxState.sandboxIsolates(ctxSbx)) throw new Error("vm помечен как изолирующий уровень");
	});

	await check("sandbox: невалидный --sandbox-level игнорируется, уровень берётся из .sandbox", async () => {
		// Опечатка в флаге на проекте с .sandbox=untrusted НЕ должна означать
		// «полная неизоляция»: флаг игнорируется (с разовым предупреждением),
		// падаем на маркер → untrusted, а не на off.
		writeFileSync(fixture + "/.sandbox", "untrusted\n");
		const piTypo = makePi();
		piTypo.getFlag = (name) => (name === "sandbox-level" ? "Trusted" : false);
		sbxExt.default(piTypo);
		const warns = [];
		const ctxTypo = { ...noUiCtx, hasUI: true, cwd: fixture, ui: { ...noUiCtx.ui, notify: (m) => warns.push(String(m)), select: async () => undefined } };
		await piTypo.handlers.session_start({ type: "session_start", reason: "startup" }, ctxTypo);
		if (!warns.some((w) => w.includes("Trusted"))) throw new Error("нет предупреждения о невалидном флаге: " + JSON.stringify(warns));
		const ev = { toolName: "bash", input: { command: "echo typo" } };
		const res = await piTypo.handlers.tool_call(ev, ctxTypo);
		const wrapped = String(ev.input.command);
		if (globalThis.__piBackendOk) {
			// заголовок wrap-комментария несёт уровень на обеих платформах
			if (!/bwrap|sandbox-exec/.test(wrapped) || !wrapped.includes("sandbox:untrusted"))
				throw new Error("битый флаг дал не-untrusted: " + wrapped.slice(0, 150));
			if (process.platform === "linux" && !wrapped.includes("--unshare-net"))
				throw new Error("untrusted без --unshare-net: " + wrapped.slice(0, 150));
		} else if (!res?.block || !/бэкенд|backend/i.test(String(res.reason))) {
			// без рабочего бэкенда уровень активен = fail-closed блок, а не тихий off
			throw new Error("битый флаг дал off вместо untrusted: " + wrapped.slice(0, 150));
		}
		writeFileSync(fixture + "/.sandbox", "dev\n");
	});

	await check("sandbox: побитый .sandbox — разовое предупреждение и считаем off", async () => {
		process.env.PI_SANDBOX_TRUST_FILE = join(tmpdir(), `pi-sbx-trust-none-${process.pid}.json`);
		writeFileSync(fixture + "/.sandbox", "Trusted\n");
		const piBroken = makePi();
		sbxExt.default(piBroken);
		const warns = [];
		const ctxBroken = { ...noUiCtx, hasUI: true, cwd: fixture, ui: { ...noUiCtx.ui, notify: (m) => warns.push(String(m)), select: async () => undefined } };
		await piBroken.handlers.session_start({ type: "session_start", reason: "startup" }, ctxBroken);
		if (!warns.some((w) => /побит/i.test(w))) throw new Error("нет предупреждения о побитом .sandbox: " + JSON.stringify(warns));
		// семантика null не изменилась: off → команда не тронута
		const ev = { toolName: "bash", input: { command: "echo broken-marker" } };
		const res = await piBroken.handlers.tool_call(ev, ctxBroken);
		if (res !== undefined || ev.input.command !== "echo broken-marker")
			throw new Error("побитый маркер не считается off: " + JSON.stringify(res) + " " + String(ev.input.command).slice(0, 120));
		// предупреждение разовое: повторный session_start его не добавляет
		const warns2 = [];
		await piBroken.handlers.session_start({ type: "session_start", reason: "resume" }, { ...ctxBroken, ui: { ...ctxBroken.ui, notify: (m) => warns2.push(String(m)) } });
		if (warns2.length !== 0) throw new Error("предупреждение о побитом .sandbox повторилось: " + JSON.stringify(warns2));
		writeFileSync(fixture + "/.sandbox", "dev\n");
		delete process.env.PI_SANDBOX_TRUST_FILE;
	});

	await check("sandbox: без маркера — passthrough", async () => {
		const plain = join(homedir(), "pi-sbx-fixture-plain");
		if (!existsSync(plain + "/.git")) {
			mkdirSync(plain, { recursive: true });
			execFileSync("git", ["init", "-q"], { cwd: plain });
		}
		const ev = { toolName: "bash", input: { command: "echo plain" } };
		await pi.handlers.tool_call(ev, { ...noUiCtx, cwd: plain });
		if (ev.input.command !== "echo plain") throw new Error("команду тронули: " + ev.input.command);
	});
}


// === 5. sandbox: trust prompt (project_trust + session_start fallback) ===
{
	const { unlinkSync, readFileSync: rfs } = await import("node:fs");
	const trustFile = join(tmpdir(), `pi-sbx-trust-test-${process.pid}.json`);
	const cleanStore = () => { try { unlinkSync(trustFile); } catch {} };
	process.env.PI_SANDBOX_TRUST_FILE = trustFile;

	const plain = join(homedir(), "pi-sbx-fixture-plain"); // без .sandbox
	const mkCtx = (cwd) => ({
		hasUI: true,
		cwd,
		mode: "default",
		signal: new AbortController().signal,
		ui: {
			theme: { fg: (_c, t) => t, bold: (t) => t, bg: (_c, t) => t },
			setStatus: () => {},
			notify: () => {},
			select: async () => undefined,
		},
	});

	await check("sandbox-trust: project_trust без маркера спрашивает уровень и запоминает", async () => {
		cleanStore();
		const sbxExt2 = jiti("../extensions/sandbox/index.ts");
		const pi2 = makePi();
		sbxExt2.default(pi2);
		let calls = 0;
		const ctxT = mkCtx(plain);
		ctxT.ui.select = async (_t, opts) => { calls++; return opts[2]; };
		const res = await pi2.handlers.project_trust({ type: "project_trust", cwd: plain }, ctxT);
		if (calls !== 1) throw new Error("select не вызван: " + calls);
		if (res.trusted !== "no" || res.remember !== true) throw new Error("неверный результат: " + JSON.stringify(res));
		const store = JSON.parse(rfs(trustFile, "utf8"));
		if (store[plain]?.level !== "untrusted") throw new Error("не сохранено: " + JSON.stringify(store));
	});

	await check("sandbox-trust: сохранённое решение — без вопроса, уровень применяется", async () => {
		const sbxExt3 = jiti("../extensions/sandbox/index.ts");
		const pi3 = makePi();
		sbxExt3.default(pi3);
		let calls = 0;
		const ctxT = mkCtx(plain);
		ctxT.ui.select = async () => { calls++; return "x"; };
		const res = await pi3.handlers.project_trust({ type: "project_trust", cwd: plain }, ctxT);
		if (calls !== 0) throw new Error("спросил повторно");
		if (res.trusted !== "no") throw new Error("неверный trust: " + JSON.stringify(res));
		const ev = { toolName: "bash", input: { command: "echo x" } };
		const resCall = await pi3.handlers.tool_call(ev, { ...noUiCtx, cwd: plain });
		const wrapped = String(ev.input.command);
		if (globalThis.__piBackendOk) {
			// untrusted должен дать сетевой blockade: bwrap --unshare-net (Linux) или
			// sandbox-exec-профиль с deny network (macOS)
			const backend = process.platform === "linux" ? "unshare-net" : "sandbox-exec";
			if (!wrapped.includes(backend)) throw new Error("не применён untrusted: " + wrapped.slice(0, 150));
		} else if (!resCall?.block || !/бэкенд|backend/i.test(String(resCall.reason))) {
			// без рабочего бэкенда «уровень применяется» = fail-closed блок, не тихий пропуск
			throw new Error("ни wrap, ни fail-closed блока: " + wrapped.slice(0, 150));
		}
	});

	await check("sandbox-trust: маркер .sandbox — промпт не показывается", async () => {
		const sbxExt4 = jiti("../extensions/sandbox/index.ts");
		const pi4 = makePi();
		sbxExt4.default(pi4);
		let calls = 0;
		const fixture = join(homedir(), "pi-sbx-fixture"); // .sandbox = dev
		const ctxT = mkCtx(fixture);
		ctxT.ui.select = async () => { calls++; return "x"; };
		const res = await pi4.handlers.project_trust({ type: "project_trust", cwd: fixture }, ctxT);
		if (calls !== 0) throw new Error("спросил при маркере");
		if (res.trusted !== "yes") throw new Error("dev должен быть yes: " + JSON.stringify(res));
	});

	await check("sandbox-trust: session_start-фолбэк спрашивает при первом старте, не спрашивает при resume", async () => {
		cleanStore();
		const sbxExt5 = jiti("../extensions/sandbox/index.ts");
		const pi5 = makePi();
		sbxExt5.default(pi5);
		let calls = 0;
		const ctxS = mkCtx(plain);
		ctxS.ui.select = async (_t, opts) => { calls++; return opts[1]; };
		await pi5.handlers.session_start({ type: "session_start", reason: "startup" }, ctxS);
		if (calls !== 1) throw new Error("select не вызван: " + calls);
		const store = JSON.parse(rfs(trustFile, "utf8"));
		if (store[plain]?.level !== "dev") throw new Error("не сохранено: " + JSON.stringify(store));
		const ctxS2 = mkCtx(plain);
		ctxS2.ui.select = async () => { calls++; return "x"; };
		await pi5.handlers.session_start({ type: "session_start", reason: "resume" }, ctxS2);
		if (calls !== 1) throw new Error("спросил при resume: " + calls);
	});

	await check("sandbox-trust: L0 (off) — тоже сохраняется, при следующем старте не спрашивает", async () => {
		cleanStore();
		const sbxExt6 = jiti("../extensions/sandbox/index.ts");
		const pi6 = makePi();
		sbxExt6.default(pi6);
		let calls = 0;
		const ctxT = mkCtx(plain);
		ctxT.ui.select = async (_t, opts) => { calls++; return opts[0]; }; // «Доверяю (L0)»
		const res = await pi6.handlers.project_trust({ type: "project_trust", cwd: plain }, ctxT);
		if (res.trusted !== "yes") throw new Error("L0 должен быть yes: " + JSON.stringify(res));
		const store = JSON.parse(rfs(trustFile, "utf8"));
		if (store[plain]?.level !== "off") throw new Error("off не сохранён: " + JSON.stringify(store));
		// следующая сессия в том же проекте — без промпта и без песочницы
		const sbxExt7 = jiti("../extensions/sandbox/index.ts");
		const pi7 = makePi();
		sbxExt7.default(pi7);
		ctxT.ui.select = async () => { calls++; return "x"; };
		const res2 = await pi7.handlers.project_trust({ type: "project_trust", cwd: plain }, ctxT);
		if (calls !== 1) throw new Error("спросил повторно при сохранённом off");
		if (res2.trusted !== "yes") throw new Error("неверный trust: " + JSON.stringify(res2));
		const ev = { toolName: "bash", input: { command: "echo x" } };
		await pi7.handlers.tool_call(ev, { ...noUiCtx, cwd: plain });
		if (/sandbox-exec|bwrap/.test(String(ev.input.command))) throw new Error("off, но команда завёрнута");
	});

	delete process.env.PI_SANDBOX_TRUST_FILE;
	// фикстуры — только для этого смоука, в $HOME их не оставляем
	rmSync(join(homedir(), "pi-sbx-fixture"), { recursive: true, force: true });
	rmSync(join(homedir(), "pi-sbx-fixture-plain"), { recursive: true, force: true });
}


// === 6. session-insights (skills) ===
{
	const { spawnSync } = await import("node:child_process");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const script = fileURLToPath(new URL("../skills/session-insights/scripts/insights.py", import.meta.url));

	// Синтетическая фикстура под временным $HOME: тесты не должны зависеть от
	// реальных сессий разработчика (на CI-раннере ~/.pi/agent/sessions пуст).
	const fakeHome = mkdtempSync(join(tmpdir(), "pi-insights-home-"));
	try {
		const sessDir = join(fakeHome, ".pi", "agent", "sessions", "home-fake--project--");
		mkdirSync(sessDir, { recursive: true });
		const nowIso = new Date().toISOString();
		const records = [JSON.stringify({ type: "session", id: "fixture-session", cwd: "/home/fake/project", timestamp: nowIso })];
		for (let i = 0; i < 6; i++) {
			records.push(JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: `вопрос ${i}` }], timestamp: Date.now() } }));
			records.push(JSON.stringify({
				type: "message",
				message: { role: "assistant", model: "test-model", content: [{ type: "text", text: `ответ ${i}` }], usage: { input: 10, output: 5, cost: { total: 0.01 } }, timestamp: Date.now() },
			}));
		}
		writeFileSync(join(sessDir, `${nowIso.slice(0, 19).replace(/:/g, "-")}_fixture-0001.jsonl`), records.join("\n") + "\n");
		// sessions.py берёт корень из PI_CODING_AGENT_DIR (в этом процессе он указан на
		// guard-фикстуру, строка 15), поэтому перекатываем явно оба варианта
		const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome,
			PI_CODING_AGENT_DIR: join(fakeHome, ".pi", "agent"),
			SESSION_INSIGHTS_ROOT: sessDir,
			SESSION_INSIGHTS_LEDGER: join(fakeHome, "ledger.md") };

		await check("session-insights: insights.py --json валиден (на фикстуре)", async () => {
			const r = spawnSync("python3", [script, "--since", "90d", "--json"], { encoding: "utf8", timeout: 120000, env });
			if (r.status !== 0) throw new Error("exit " + r.status + ": " + (r.stderr || "").slice(0, 200));
			const d = JSON.parse(r.stdout);
			for (const k of ["totals", "sessions_top", "tool_errors", "max_tool_output_chars", "signals", "corrections", "by_project", "prompt_keywords"]) {
				if (!(k in d)) throw new Error("нет ключа " + k);
			}
			if (!Number.isInteger(d.totals.sessions) || d.totals.sessions <= 0) throw new Error("sessions = " + d.totals.sessions);
		});

		await check("session-insights: sessions.summarize_session парсит сессию (на фикстуре)", async () => {
			const lib = fileURLToPath(new URL("../skills/session-insights/scripts/sessions.py", import.meta.url));
			const r = spawnSync("python3", [
				"-c",
				`import sys, os; sys.path.insert(0, os.path.dirname(sys.argv[1])); import sessions as S
from pathlib import Path
found = 0
for p in S.iter_session_files(include_subagents=False):
    s = S.summarize_session(p)
    if s and s.message_count >= 10:
        assert s.id and s.cwd, p
        assert s.tool_result_count >= 0 and s.error_count >= 0
        found += 1
assert found > 0, "нет сессий с сообщениями"
print(found)`,
				lib,

			], { encoding: "utf8", timeout: 120000, env });
			if (r.status !== 0) throw new Error((r.stderr || "").slice(0, 300));
		});
	} finally {
		rmSync(fakeHome, { recursive: true, force: true });
	}
}

// === 7. gen-speed ===
{
	const genSpeed = jiti("../extensions/gen-speed/index.ts");
	const piG = makePi();
	genSpeed.default(piG);

	// Бейдж живёт в строке статусов (ctx.ui.setStatus); к копии футера pi не возвращаемся.
	const statuses = {};
	const ctxG = {
		hasUI: true,
		mode: "tui",
		cwd: repoRoot,
		model: { id: "test-model", contextWindow: 200000, reasoning: true },
		thinkingLevel: "medium",
		getContextUsage: () => ({ tokens: 48000, contextWindow: 200000, percent: 24 }),
		sessionManager: { getEntries: () => [], getSessionName: () => "test-session", getCwd: () => repoRoot },
		ui: {
			setStatus: (key, text) => { statuses[key] = text; },
			setFooter: () => { throw new Error("gen-speed подменил футер pi — копия удалена намеренно"); },
		},
	};
	const badge = () => statuses[" a-gen-speed"];

	/** Один ассистент-ответ: старт → TTFT → дельта токенов → ещё tail мс → конец. */
	async function answer(h, ctx, opts) {
		const realNow = Date.now.bind(Date);
		let fake = opts.at;
		Date.now = () => fake;
		try {
			await h.handlers.message_start({ message: { role: "assistant", usage: { output: 0 } } }, ctx);
			fake += opts.ttft;
			await h.handlers.message_update({ message: { role: "assistant", usage: { output: opts.tokens } } }, ctx);
			fake += opts.tail;
			await h.handlers.message_end({ message: { role: "assistant", usage: { output: opts.tokens }, stopReason: opts.stopReason ?? "stop" } }, ctx);
		} finally {
			Date.now = realNow;
		}
	}

	await check("gen-speed: бейдж скорости и TTFT в строке статусов", async () => {
		await answer(piG, ctxG, { at: 1_000_000, ttft: 300, tail: 2700, tokens: 100 });
		// 100 токенов за 3.0 s = 33.3 t/s, TTFT 300 ms
		if (badge() !== "33t/s (300ms)") throw new Error("бейдж: " + badge());
	});

	await check("gen-speed: ответ короче 300ms не двигает бейдж", async () => {
		await answer(piG, ctxG, { at: 2_000_000, ttft: 100, tail: 100, tokens: 5 });
		if (badge() !== "33t/s (300ms)") throw new Error("бейдж изменился: " + badge());
	});

	await check("gen-speed: aborted-ответ не двигает бейдж", async () => {
		await answer(piG, ctxG, { at: 3_000_000, ttft: 300, tail: 2700, tokens: 500, stopReason: "aborted" });
		if (badge() !== "33t/s (300ms)") throw new Error("бейдж изменился: " + badge());
	});

	await check("gen-speed: быстрый ответ (700ms) учтён в EMA", async () => {
		await answer(piG, ctxG, { at: 4_000_000, ttft: 100, tail: 600, tokens: 90 });
		// EMA скорости от 33.3 и 128.6 (90 tok / 0.7s) с alpha 0.4 ≈ 71.4
		// EMA TTFT от 0.3 и 0.1 = 0.22s
		if (badge() !== "71t/s (220ms)") throw new Error("быстрый ответ не учтён: " + badge());
	});

	await check("gen-speed: session_start сбрасывает бейдж", async () => {
		await piG.handlers.session_start({ reason: "startup" }, ctxG);
		if (badge() !== undefined) throw new Error("бейдж не сброшен: " + badge());
	});

	await check("gen-speed: сообщение не-ассистента статистику не создаёт", async () => {
		const piU = makePi();
		genSpeed.default(piU);
		const st = {};
		const ctxU = { ...ctxG, ui: { ...ctxG.ui, setStatus: (k, v) => { st[k] = v; } } };
		await piU.handlers.message_start({ message: { role: "user", usage: { output: 0 } } }, ctxU);
		await piU.handlers.message_end({ message: { role: "user", usage: { output: 100 }, stopReason: "stop" } }, ctxU);
		if (st[" a-gen-speed"] !== undefined) throw new Error("статистика по сообщению пользователя: " + st[" a-gen-speed"]);
	});
}


// === 8. subagents ===
{
	// child.ts читает env при загрузке модуля → свежий jiti без кэша на каждый режим
	const { createJiti: createJitiForChild } = await import("jiti");
	const jitiChild = (p) => createJitiForChild(import.meta.url, { cache: false })(p);

	const subagentsExt = jiti("../extensions/subagents/index.ts");
	const pi = makePi();
	pi.registerMessageRenderer = () => {};
	subagentsExt.default(pi);

	await check("subagents: 5 инструментов зарегистрированы", () => {
		for (const name of ["spawn_agent", "agents_list", "interrupt_agent", "resume_agent", "kill_agent"]) {
			if (!pi.tools.find((t) => t.name === name)) throw new Error("нет " + name);
		}
	});
	await check("subagents: /spawn и флаг --subagents-disabled", () => {
		if (!pi.commands.some((c) => c.name === "spawn")) throw new Error("нет /spawn");
		if (!pi.flags.some((f) => f.name === "subagents-disabled")) throw new Error("нет флага");
	});
	await check("subagents: spawn без session_start -> 'not ready'", async () => {
		const tool = pi.tools.find((t) => t.name === "spawn_agent");
		const res = await tool.execute("id", { task: "x" }, new AbortController().signal, () => {}, noUiCtx);
		if (!String(res.content[0].text).includes("not ready")) throw new Error("не not-ready: " + res.content[0].text);
	});
	await check("subagents: child без child-env ничего не регистрирует", () => {
		delete process.env.PI_SUBAGENTS_CHILD_ID;
		const childExt = jitiChild("../extensions/subagents/child.ts");
		const piC = makePi();
		childExt.default(piC);
		if (piC.tools.length !== 0) throw new Error("инструменты в parent-режиме: " + piC.tools.map((t) => t.name).join(","));
	});
	await check("subagents: child с child-env регистрирует agent_done/agent_ping", async () => {
		// child.ts читает env при загрузке модуля, а jiti кэширует модуль в процессе
		// → проверяем в отдельном node-процессе
		const { spawnSync } = await import("node:child_process");
		const script = [
			"import { createJiti } from 'jiti';",
			"import { join } from 'node:path';",
			"process.env.PI_SUBAGENTS_CHILD_ID = 'smoke1';",
			"const root = process.cwd();",
			"const j = createJiti(join(root, 'package.json'), { cache: false });",
			"const m = j(join(root, 'extensions/subagents/child.ts'));",
			"const tools = [];",
			"m.default({ on(){}, registerTool:(d)=>tools.push(d.name) });",
			"if (!tools.includes('agent_done') || !tools.includes('agent_ping')) { console.error('missing: ' + tools.join(',')); process.exit(1); }",
			"console.log('ok');",
		].join("\n");
		const r = spawnSync("node", ["--input-type=module", "-e", script], { cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8" });
		if (r.status !== 0) throw new Error((r.stderr || r.stdout).slice(0, 300));
	});
}

// === guard-state: персистентность toggle ===
await check("guard-state: /bash-guard:rm пишется в guard-state.json и восстанавливается новым factory", async () => {
	const stFile = join(guardAgentDir, "guard-state.json");
	let before = false;
	try {
		before = Boolean(JSON.parse(readFileSync(stFile, "utf8"))["bash-guard"]?.rmAllowed);
	} catch {}
	const piP = makePi();
	bashGuard.default(piP);
	const rmCmd = piP.commands.find((c) => c.name === "bash-guard:rm").def;
	await rmCmd.handler("", noUiCtx); // флип
	const mid = JSON.parse(readFileSync(stFile, "utf8"))["bash-guard"];
	if (mid.rmAllowed !== !before) throw new Error("файл не обновлён: " + JSON.stringify(mid));
	// Новый factory (имитация /reload): состояние подхвачено из файла — второй флип возвращает исходный
	const piNew = makePi();
	bashGuard.default(piNew);
	await piNew.commands.find((c) => c.name === "bash-guard:rm").def.handler("", noUiCtx);
	const restored = JSON.parse(readFileSync(stFile, "utf8"))["bash-guard"];
	if (restored.rmAllowed !== before) throw new Error("состояние не восстановлено: " + JSON.stringify(restored));
});

await check("guard-state: новая сессия (startup) сбрасывает в дефолт, resume — восстанавливает", async () => {
	const stFile = join(guardAgentDir, "guard-state.json");
	const seed = (obj) => {
		mkdirSync(guardAgentDir, { recursive: true });
		writeFileSync(stFile, JSON.stringify(obj, null, 2));
	};
	const readBash = () => JSON.parse(readFileSync(stFile, "utf8"))["bash-guard"] ?? {};

	// Сеём «старое» состояние (rmAllowed=true), заводим factory (прочитает его),
	// затем новая сессия (startup) → сброс в дефолт + persist.
	seed({ "bash-guard": { rmAllowed: true } });
	const piFresh = makePi();
	bashGuard.default(piFresh);
	await piFresh.handlers.session_start({ type: "session_start", reason: "startup" }, noUiCtx);
	if (readBash().rmAllowed !== false) throw new Error("startup не сбросил rmAllowed в дефолт: " + JSON.stringify(readBash()));

	// Сеём снова (rmAllowed=true), затем resume → НЕ сбрасывает (восстанавливает).
	seed({ "bash-guard": { rmAllowed: true } });
	const piResume = makePi();
	bashGuard.default(piResume);
	await piResume.handlers.session_start({ type: "session_start", reason: "resume" }, noUiCtx);
	if (readBash().rmAllowed !== true) throw new Error("resume сбросил состояние (а должен восстановить): " + JSON.stringify(readBash()));

	// pi -c: на старте процесса reason тоже "startup", но история непустая → НЕ сбрасывает.
	seed({ "bash-guard": { rmAllowed: true } });
	const piCont = makePi();
	bashGuard.default(piCont);
	const contCtx = { ...noUiCtx, sessionManager: { buildSessionContext: () => ({ messages: [{}] }) } };
	await piCont.handlers.session_start({ type: "session_start", reason: "startup" }, contCtx);
	if (readBash().rmAllowed !== true) throw new Error("startup с историей (pi -c) сбросил состояние (а должен восстановить): " + JSON.stringify(readBash()));
});

if (savedChildId !== undefined) process.env.PI_SUBAGENTS_CHILD_ID = savedChildId;

console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL"));
process.exit(failed.length ? 1 : 0);
