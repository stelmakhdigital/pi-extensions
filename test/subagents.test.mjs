/**
 * Unit tests for the subagents extension.
 * Run: node test/subagents.test.mjs
 */
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, existsSync, unlinkSync, appendFileSync, utimesSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

import { isolateGuardEnv } from "./env.mjs";
isolateGuardEnv();

// Состояние guard'ов (если какие-то загрузятся) — в изолированный agent dir.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), `subagents-agentdir-${process.pid}`));
// Прогон из панели подагента: фабрика расширения в child-режиме ничего не регистрирует.
delete process.env.PI_SUBAGENTS_CHILD_ID;

const jiti = createJiti(fileURLToPath(import.meta.url));
const { DEFAULT_CONFIG, loadConfig, persistHandoffPreference } = jiti("../extensions/subagents/config.ts");
const agents = jiti("../extensions/subagents/agents.ts");
const session = jiti("../extensions/subagents/session.ts");
const { createTmuxBackend } = jiti("../extensions/subagents/tmux-backend.ts");
const { createHeadlessBackend, tailFile } = jiti("../extensions/subagents/headless-backend.ts");
const ext = jiti("../extensions/subagents/index.ts");
const child = jiti("../extensions/subagents/child.ts");
const sandboxState = jiti("../extensions/sandbox-state.ts");
const { buildLaunchScript, classifyPhase, waitForShellReady, renderDoctorReport, resultText, nextStallAction, closesSurfacesOnShutdown, paneRecordFile, writePaneRecord, dropPaneRecord, orphanCandidate, trailPointsToForeignPane, sweepPaneRecords, sweepForeignTrails, isShellCmd, ORPHAN_GRACE_MS, SWEEP_MAX_CLOSES, readExitSidecar, unlinkExitSidecar, runTmuxHandoff, resumePlan } = ext;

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

const tmp = mkdtempSync(join(tmpdir(), "subagents-test-"));
const emptyEnv = {};

// ── config ──

await check("config: defaults", () => {
	assert(DEFAULT_CONFIG.tmux.handoff === "never", "handoff default");
	assert(DEFAULT_CONFIG.limits.maxConcurrent === 6, "maxConcurrent");
	assert(DEFAULT_CONFIG.child.extensions === "none", "child.extensions default");
});

await check("config: global < project < env, untrusted project игнорируется", () => {
	const globalFile = join(tmp, "global.json");
	const projectFile = join(tmp, "project.json");
	writeFileSync(globalFile, JSON.stringify({ tmux: { handoff: "auto" }, limits: { maxConcurrent: 2 } }));
	writeFileSync(projectFile, JSON.stringify({ tmux: { handoff: "never" } }));

	let c = loadConfig({ cwd: tmp, projectTrusted: false, env: emptyEnv, globalFile, projectFile });
	assert(c.tmux.handoff === "auto", "project (untrusted) не должен переопределять global: " + c.tmux.handoff);

	c = loadConfig({ cwd: tmp, projectTrusted: true, env: emptyEnv, globalFile, projectFile });
	assert(c.tmux.handoff === "never", "project должен переопределить global: " + c.tmux.handoff);
	assert(c.limits.maxConcurrent === 2, "merge секций (global maxConcurrent)");

	c = loadConfig({ cwd: tmp, projectTrusted: true, env: { ...emptyEnv, PI_SUBAGENTS_HANDOFF: "never" }, globalFile, projectFile });
	assert(c.tmux.handoff === "never", "env переопределяет файлы");

	c = loadConfig({ cwd: tmp, env: { ...emptyEnv, PI_SUBAGENTS_MAX_CONCURRENT: "9" }, globalFile, projectFile });
	assert(c.limits.maxConcurrent === 9, "env maxConcurrent");
});

await check("config: env-оверрайды не пишут в DEFAULT_CONFIG", () => {
	const before = JSON.stringify(DEFAULT_CONFIG);
	loadConfig({ cwd: tmp, env: { ...emptyEnv, PI_SUBAGENTS_MAX_CONCURRENT: "2", PI_SUBAGENTS_HANDOFF: "auto" }, globalFile: join(tmp, "nope-g.json"), projectFile: join(tmp, "nope-p.json") });
	assert(JSON.stringify(DEFAULT_CONFIG) === before, "DEFAULT_CONFIG изменён: " + JSON.stringify(DEFAULT_CONFIG));
});

await check("config: числа из файла приводятся (intervalMs 0, maxConcurrent 0, shellReadyMs строка)", () => {
	const file = join(tmp, "numbers.json");
	writeFileSync(file, JSON.stringify({ watch: { intervalMs: 0 }, limits: { maxConcurrent: 0 }, tmux: { shellReadyMs: "быстро" } }));
	const c = loadConfig({ cwd: tmp, env: emptyEnv, globalFile: file, projectFile: join(tmp, "nope-p.json") });
	assert(c.watch.intervalMs === DEFAULT_CONFIG.watch.intervalMs, "intervalMs: " + c.watch.intervalMs);
	assert(c.limits.maxConcurrent === DEFAULT_CONFIG.limits.maxConcurrent, "maxConcurrent: " + c.limits.maxConcurrent);
	assert(c.tmux.shellReadyMs === DEFAULT_CONFIG.tmux.shellReadyMs, "shellReadyMs: " + c.tmux.shellReadyMs);
});

await check("config: битый JSON не роняет", () => {
	const bad = join(tmp, "bad.json");
	writeFileSync(bad, "{oops");
	const c = loadConfig({ cwd: tmp, env: emptyEnv, globalFile: bad });
	assert(c.tmux.handoff === "never", "fallback на defaults");
});

await check("config: persistHandoffPreference пишет tmux.handoff и сохраняет остальные ключи", () => {
	const file = join(tmp, "persist.json");
	writeFileSync(file, JSON.stringify({ tmux: { sessionName: "pi" }, widget: { enabled: false } }));
	assert(persistHandoffPreference("never", file), "write ok");
	const data = JSON.parse(readFileSync(file, "utf8"));
	assert(data.tmux.handoff === "never", "handoff записан");
	assert(data.tmux.sessionName === "pi", "остальные ключи сохранены");
	assert(data.widget.enabled === false, "другие секции сохранены");
});

// ── agents ──

const AGENT_MD = `---
name: scout
description: Fast codebase recon
model: anthropic/claude-haiku
thinking: minimal
tools: read, bash
session-mode: lineage-only
auto-exit: true
---

You are a scout. Map things quickly.
`;

await check("agents: parseFrontmatter + parseAgentDefinition", () => {
	const def = agents.parseAgentDefinition(AGENT_MD, "fallback", "project", "/x/scout.md");
	assert(def.name === "scout", "name");
	assert(def.model === "anthropic/claude-haiku", "model");
	assert(def.sessionMode === "lineage", "session-mode lineage-only -> lineage");
	assert(def.autoExit === true, "auto-exit");
	assert(def.interactive === false, "interactive = !autoExit по умолчанию");
	assert(def.body.includes("You are a scout"), "body сохранён");
});

await check("agents: interactive переопределяется явно", () => {
	const def = agents.parseAgentDefinition(
		"---\nname: planner\nauto-exit: false\ninteractive: false\n---\nbody\n",
		"p",
		"project",
		"/x",
	);
	assert(def.interactive === false, "явное interactive: false");
});

await check("agents: discovery project > global", () => {
	const projectDir = join(tmp, "agents-project");
	const globalDir = join(tmp, "agents-global");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(globalDir, { recursive: true });
	writeFileSync(join(globalDir, "scout.md"), "---\nname: scout\ndescription: global\n---\nglobal body\n");
	writeFileSync(join(projectDir, "scout.md"), AGENT_MD);
	writeFileSync(join(projectDir, "worker.md"), "---\nname: worker\n---\nworker body\n");
	const defs = agents.discoverAgents(tmp, { projectDir, globalDir });
	const scout = defs.find((d) => d.name === "scout");
	assert(scout.source === "project", "project теньюет global: " + scout.source);
	assert(defs.find((d) => d.name === "worker"), "worker есть");
	assert(agents.resolveAgent(tmp, "scout", { projectDir, globalDir })?.body.includes("scout"), "resolveAgent");
	assert(agents.resolveAgent(tmp, "nope", { projectDir, globalDir }) === undefined, "unknown -> undefined");
});

await check("agents: buildChildToolAllowlist добавляет child-инструменты", () => {
	const def = agents.parseAgentDefinition(AGENT_MD, "s", "project", "/x");
	const list = agents.buildChildToolAllowlist(def);
	assert(list.includes("read") && list.includes("bash"), "allowlist из frontmatter");
	assert(list.includes("agent_done") && list.includes("agent_ping"), "child-инструменты добавлены");
	assert(agents.buildChildToolAllowlist(undefined, "edit") === "edit,agent_done,agent_ping", "override");
	assert(agents.buildChildToolAllowlist(undefined, undefined) === undefined, "без списка -> undefined");
});

await check("agents: resolveSessionMode / resolveChildCwd", () => {
	const def = agents.parseAgentDefinition(AGENT_MD, "s", "project", "/x");
	assert(agents.resolveSessionMode(def) === "lineage", "default mode");
	assert(agents.resolveSessionMode(def, true) === "fork", "fork override");
	assert(agents.resolveSessionMode(undefined) === "standalone", "no def");
	const cwdDef = agents.parseAgentDefinition("---\nname: x\ncwd: subdir\n---\nb\n", "x", "project", "/x");
	assert(agents.resolveChildCwd(cwdDef, undefined, "/base") === "/base/subdir", "relative cwd");
	assert(agents.resolveChildCwd(cwdDef, "/other", "/base") === "/other", "override cwd");
});

// ── session ──

await check("session: sessionDirNameFor", () => {
	assert(session.sessionDirNameFor("/home/user/Code") === "--home-user-Code--", "encode: " + session.sessionDirNameFor("/home/user/Code"));
});

await check("session: standalone — только header", () => {
	const files = new Map();
	const s = session.createChildSession({
		mode: "standalone",
		sessionsRoot: "/sessions",
		cwd: "/proj",
		sessionId: "abc-123",
		now: new Date("2026-01-01T00:00:00.123Z"),
		writeFile: (f, d) => files.set(f, d),
	});
	assert(s.file.includes("--proj--"), "каталог cwd: " + s.file);
	assert(s.file.endsWith("_abc-123.jsonl"), "имя файла: " + s.file);
	const lines = files.get(s.file).trim().split("\n");
	assert(lines.length === 1, "одна строка");
	const header = JSON.parse(lines[0]);
	assert(header.type === "session" && header.version === 3 && header.id === "abc-123", "header");
	assert(!header.parentSession, "нет parentSession");
});

await check("session: каталог дочернего cwd создаётся (спавн в свежий worktree)", () => {
	const s = session.createChildSession({
		mode: "standalone",
		sessionsRoot: join(tmp, "sessions-fresh"),
		cwd: "/worktrees/feature-x",
		sessionId: "fresh-1",
		now: new Date("2026-01-01T00:00:00.123Z"),
	});
	assert(existsSync(s.file), "файл не создан: " + s.file);
	assert(readFileSync(s.file, "utf8").includes('"type":"session"'), "header не записан");
});

await check("session: lineage — parentSession в header", () => {
	const files = new Map();
	const s = session.createChildSession({
		mode: "lineage",
		sessionsRoot: "/sessions",
		cwd: "/proj",
		parentSessionFile: "/sessions/parent.jsonl",
		sessionId: "lin-1",
		now: new Date("2026-01-01T00:00:00.123Z"),
		writeFile: (f, d) => files.set(f, d),
	});
	const header = JSON.parse(files.get(s.file).trim().split("\n")[0]);
	assert(header.parentSession === "/sessions/parent.jsonl", "parentSession");
});

await check("session: fork — копирование ветви без старого header", () => {
	// Вызывающий (spawnAgentInternal) уже отфильтровал старый header.
	const branch = [
		{ type: "message", id: "m1", parentId: null, message: { role: "user", content: "hi" } },
		{ type: "message", id: "m2", parentId: "m1", message: { role: "assistant", content: [] } },
	];	const files = new Map();
	const s = session.createChildSession({
		mode: "fork",
		sessionsRoot: "/sessions",
		cwd: "/child",
		parentSessionFile: "/sessions/parent.jsonl",
		parentBranchEntries: branch,
		sessionId: "fork-1",
		now: new Date("2026-01-01T00:00:00.123Z"),
		writeFile: (f, d) => files.set(f, d),
	});
	const lines = files.get(s.file).trim().split("\n").map((l) => JSON.parse(l));
	assert(lines[0].type === "session" && lines[0].id === "fork-1", "новый header");
	assert(lines.length === 3, "header + 2 записи: " + lines.length);
	assert(lines[1].id === "m1" && lines[2].id === "m2", "записи скопированы с id");
	assert(lines.length === 3 && !lines.some((l) => l.id === "old"), "только новый header + ветвь");
});

await check("session: sessionsRootFor — getSessionDir() это per-cwd подкаталог, а не корень", () => {
	assert(session.sessionsRootFor("/h/.pi/agent/sessions/--tmp-x--") === "/h/.pi/agent/sessions", "корень");
});

await check("session: lastAssistantText", () => {
	const lines = [
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "first" }] } }),
		JSON.stringify({ type: "message", message: { role: "user", content: "q" } }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "final answer" }] } }),
		"not-json",
	];
	assert(session.lastAssistantText(lines) === "final answer", "последний текст");
	const placeholder = [
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "  (no response)" }] } }),
	];
	assert(session.lastAssistantText(placeholder) === undefined, "плейсхолдер (no response) не считается ответом");
});

// ── tmux backend ──

function fakeRunner(handlers) {
	const calls = [];
	const runner = (args) => {
		calls.push(args);
		for (const [prefix, reply] of Object.entries(handlers)) {
			if (args.join(" ").startsWith(prefix)) {
				if (reply instanceof Error) throw reply;
				return reply;
			}
		}
		return "";
	};
	return { runner, calls };
}

await check("tmux: createSurface — split-window из $TMUX_PANE + rename + select-layout tiled", async () => {
	const { runner, calls } = fakeRunner({
		"split-window": "@7 %42",
	});
	const be = createTmuxBackend({ runner, env: { TMUX: "/tmp/tmux-1/default", TMUX_PANE: "%1" } });
	const surface = await be.createSurface({ name: "scout" });
	assert(surface.kind === "pane" && surface.target === "%42", "surface: " + JSON.stringify(surface));
	assert(calls[0][0] === "split-window" && calls[0].includes("-d") && calls[0].includes("-h"), "split -d -h");
	assert(calls[0][calls[0].indexOf("-t") + 1] === "%1", "target = панель родителя");
	assert(calls[1][0] === "rename-window" && calls[1].includes("scout"), "rename");
	assert(calls[2].join(" ") === "select-layout -t @7 tiled", "tiled: " + calls[2].join(" "));
});

await check("tmux: createSurface вне tmux -> ошибка", async () => {
	const { runner } = fakeRunner({});
	const be = createTmuxBackend({ runner, env: {} });
	let threw = false;
	try {
		await be.createSurface({ name: "x" });
	} catch (e) {
		threw = true;
		assert(String(e.message).includes("tmux"), "текст ошибки: " + e.message);
	}
	assert(threw, "ожидалось исключение");
});

await check("tmux: probe — нет TMUX / сервер упал", async () => {
	const be1 = createTmuxBackend({ runner: fakeRunner({}).runner, env: {} });
	assert((await be1.probe()).ok === false, "нет TMUX");
	const be2 = createTmuxBackend({ runner: fakeRunner({ "list-sessions": new Error("no server") }).runner, env: { TMUX: "x" } });
	assert((await be2.probe()).ok === false, "нет сервера");
	const be3 = createTmuxBackend({ runner: fakeRunner({ "list-sessions": "" }).runner, env: { TMUX: "x" } });
	assert((await be3.probe()).ok === true, "ок");
});

await check("tmux: sendCommand / sendEscape / close / captureTail", async () => {
	const { runner, calls } = fakeRunner({
		"list-panes": "%42",
		"capture-pane": "line1\n__SUBAGENT_EXIT_1__",
		"display-message": "@7",
	});
	const be = createTmuxBackend({ runner, env: { TMUX: "x", TMUX_PANE: "%1" } });
	const s = { kind: "pane", target: "%42" };
	await be.sendCommand(s, "/tmp/a b.sh");
	assert(calls[calls.length - 2].join(" ") === 'send-keys -t %42 -l bash /tmp/a b.sh', "send-keys -l: " + calls[calls.length - 2].join(" "));
	assert(calls[calls.length - 1].join(" ") === "send-keys -t %42 C-m", "C-m");
	await be.sendText(s, "line1\nline2");
	assert(calls[calls.length - 2].join(" ") === "send-keys -t %42 -l line1 line2", "sendText replaces newlines for TUI input");
	assert(calls[calls.length - 1].join(" ") === "send-keys -t %42 C-m", "sendText C-m");
	await be.sendEscape(s);
	assert(calls[calls.length - 1].join(" ") === "send-keys -t %42 Escape", "Escape");
	assert(await be.isAlive(s) === true, "alive");
	const tail = await be.captureTail(s, 5);
	assert(tail.includes("__SUBAGENT_EXIT_1__"), "capture");
	await be.close(s);
	const last3 = calls.slice(-3).map((c) => c.join(" "));
	assert(last3[0] === "display-message -p -t %42 #{window_id}", "window_id до kill: " + last3[0]);
	assert(last3[1] === "kill-pane -t %42", "close pane");
	assert(last3[2] === "select-layout -t @7 tiled", "rebalance после kill: " + last3[2]);
});

await check("tmux: isAlive=false при мёртвой панели, close мёртвой не роняет", async () => {
	const { runner } = fakeRunner({ "list-panes": new Error("can't find pane") });
	const be = createTmuxBackend({ runner, env: { TMUX: "x" } });
	const s = { kind: "pane", target: "%99" };
	assert(await be.isAlive(s) === false, "dead");
	await be.close(s); // не должно бросить
});

await check("tmux: batchStatus — один list-panes на всех", async () => {
	const { runner, calls } = fakeRunner({ "list-panes": "%42\n%43\n" });
	const be = createTmuxBackend({ runner, env: { TMUX: "x" } });
	const map = await be.batchStatus([
		{ kind: "pane", target: "%42" },
		{ kind: "pane", target: "%99" },
	]);
	assert(map.get("%42") === true && map.get("%99") === false, "map: " + [...map]);
	assert(calls.length === 1 && calls[0][0] === "list-panes" && calls[0].includes("-s"), "один вызов list-panes -s");
});

await check("shutdown: панели закрываем только на quit (reload не убивает прогоны)", () => {
	assert(closesSurfacesOnShutdown("quit") === true, "quit обязан закрывать панели");
	for (const reason of ["reload", "new", "resume", "fork", undefined]) {
		assert(closesSurfacesOnShutdown(reason) === false, `${reason} не должен закрывать панели`);
	}
});

// ── launch script ──

function makeRunning(overrides = {}) {
	return {
		id: "id123456",
		name: "Scout: Auth",
		agent: "scout",
		task: "Map the auth module",
		surface: { kind: "pane", target: "%42" },
		sessionFile: "/sessions/--proj--/f.jsonl",
		activityFile: "/art/scout-activity.json",
		launchScript: "/art/scout.launch.sh",
		startTime: 0,
		autoExit: true,
		interactive: false,
		phase: "starting",
		stallPingSent: false,
		finished: false,
		...overrides,
	};
}

await check("launch script: базовая структура и цитирование", () => {
	const script = buildLaunchScript({
		r: makeRunning(),
		def: undefined,
		params: { task: "Map the 'auth' module", skills: "scout, style" },
		childCwd: "/home/me/proj",
		model: "anthropic/claude-haiku:minimal",
		systemPromptFile: "/art/sys.md",
		childSessionFile: "/sessions/--proj--/f.jsonl",
		autoExit: true,
	});
	const lines = script.split("\n");
	assert(lines[0] === "#!/bin/bash", "shebang");
	assert(lines[2].startsWith("cd '"), "cd с кавычками: " + lines[2]);
	const envLine = lines[3];
	assert(envLine.includes("PI_SUBAGENTS_CHILD_ID=id123456"), "child id env");
	assert(envLine.includes("PI_CMDER_ROLE=agent"), "панель подагента не претендует на роль conductor'а");
	assert(envLine.includes("PI_SUBAGENTS_AUTO_EXIT=1"), "auto-exit env");
	const piLine = envLine.slice(envLine.indexOf("pi "));
	assert(piLine.includes(`--session /sessions/--proj--/f.jsonl`), "--session");
	assert(piLine.includes("-e "), "-e child");
	assert(piLine.includes("--model anthropic/claude-haiku:minimal"), "model:thinking");
	assert(piLine.includes("--append-system-prompt /art/sys.md"), "system prompt file");
	assert(piLine.includes("--exclude-tools spawn_agent,agents_list,interrupt_agent,resume_agent"), "exclude parent tools");
	assert(piLine.includes("--no-extensions"), "детерминированное окружение ребёнка по умолчанию");
	const allEnv = buildLaunchScript({ r: makeRunning(), def: undefined, params: { task: "x" }, childCwd: "/p", model: undefined, childSessionFile: "/s.jsonl", autoExit: true, childExtensions: "all" });
	assert(!allEnv.includes("--no-extensions"), "child.extensions=all отключает --no-extensions");
	assert(piLine.includes(`'Map the '\\''auth'\\'' module'`), "task в single-quotes с экранированием: " + piLine);
	assert(piLine.includes("/skill:scout") && piLine.includes("/skill:style"), "skills");
	assert(lines[lines.length - 1] === 'echo "__SUBAGENT_EXIT_$?"', "sentinel");
});

await check("sentinel contract: строка launch-скрипта матчит EXIT_SENTINEL_RE", () => {
	const script = ext.buildLaunchScript({ r: makeRunning(), def: undefined, params: { task: "x" }, childCwd: "/p", model: undefined, childSessionFile: "/s.jsonl", autoExit: true, childExtensions: "none" });
	const lastLine = script.trim().split("\n").pop();
	assert(lastLine === 'echo "__SUBAGENT_EXIT_$?"', "последняя строка скрипта: " + lastLine);
	// Регрессия: regex и фактическая строка панели (__SUBAGENT_EXIT_1, без хвостовых __) должны совпадать.
	assert(ext.EXIT_SENTINEL_RE.test("Error: Model nope/ghost not found\n__SUBAGENT_EXIT_1"), "матчит реальную строку");
	assert(ext.EXIT_SENTINEL_RE.test("__SUBAGENT_EXIT_0"), "матчит exit 0");
});

await check("launch script: resume — без task, с resumeMessage и allowlist", () => {
	const def = agents.parseAgentDefinition(AGENT_MD, "s", "project", "/x");
	const script = buildLaunchScript({
		r: makeRunning({ name: "Resume x" }),
		def,
		params: { task: "please continue with v2" },
		childCwd: "/proj",
		model: undefined,
		childSessionFile: "/old/session.jsonl",
		resumeMessage: "please continue with v2",
		autoExit: false,
	});
	assert(script.includes("--tools 'read,bash,agent_done,agent_ping'") || script.includes("--tools read,bash,agent_done,agent_ping"), "allowlist: " + script);
	assert(script.includes("PI_SUBAGENTS_AUTO_EXIT=0"), "auto-exit off");
	assert(script.includes("--session /old/session.jsonl"), "resume --session");
});

await check("resumePlan: cwd из заголовка, fallback, имя и auto-exit", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-resume-"));
	const live = mkdtempSync(join(tmpdir(), "sub-cwd-"));
	const s1 = join(dir, "sess-a.jsonl");
	writeFileSync(s1, JSON.stringify({ type: "session", cwd: live }) + "\n", "utf8");
	const p1 = resumePlan({ sessionPath: s1 }, "/fallback");
	assert(p1.childCwd === live, "cwd из заголовка");
	assert(p1.displayName === "Resume sess-a.jsonl", "имя по умолчанию: " + p1.displayName);
	assert(p1.autoExit === true && p1.interactive === false, "auto-exit по умолчанию");
	const s2 = join(dir, "sess-b.jsonl");
	writeFileSync(s2, JSON.stringify({ type: "session", cwd: "/nonexistent-xyz" }) + "\n", "utf8");
	assert(resumePlan({ sessionPath: s2 }, "/fallback").childCwd === "/fallback", "мёртвый cwd из заголовка → fallback");
	const s3 = join(dir, "sess-c.jsonl");
	writeFileSync(s3, "не json\n", "utf8");
	assert(resumePlan({ sessionPath: s3 }, "/fb").childCwd === "/fb", "битый заголовок → fallback");
	const p2 = resumePlan({ sessionPath: s1, autoExit: false }, "/fb", "  Мой имя  ");
	assert(p2.displayName === "Мой имя" && p2.interactive === true && p2.autoExit === false, "имя и interactive");
});

// ── watchdog classification ──

function snap(overrides = {}) {
	return { v: 1, childId: "x", seq: 1, ts: Date.now(), agentActive: false, turnActive: false, providerActive: false, toolActive: false, ...overrides };
}

await check("watchdog: starting/active/waiting/stalled", () => {
	const now = Date.now();
	let r = makeRunning();
	assert(classifyPhase(r, now, 30_000) === "starting", "нет снапшота -> starting");
	r.lastSnapshot = snap({ ts: now - 1000, toolActive: true, toolName: "bash" });
	assert(classifyPhase(r, now, 30_000) === "active", "свежий busy -> active");
	r.lastSnapshot = snap({ ts: now - 1000 });
	assert(classifyPhase(r, now, 30_000) === "waiting", "свежий idle -> waiting");
	r.lastSnapshot = snap({ ts: now - 60_000, agentActive: true });
	assert(classifyPhase(r, now, 30_000) === "stalled", "устаревший busy -> stalled");
	r.lastSnapshot = snap({ ts: now - 60_000 });
	assert(classifyPhase(r, now, 30_000) === "waiting", "устаревший idle -> waiting (не ложный stall)");
});

// ── v2: agents — spawning / deny-tools / bundled ──

await check("agents: spawning и deny-tools из frontmatter", () => {
	const def = agents.parseAgentDefinition(
		"---\nname: boss\nspawning: true\ndeny-tools: edit, write\n---\nbody\n",
		"boss",
		"project",
		"/x",
	);
	assert(def.spawning === true, "spawning: true");
	assert(def.denyTools === "edit, write", "deny-tools: " + def.denyTools);
	const off = agents.parseAgentDefinition("---\nname: plain\n---\nb\n", "plain", "project", "/x");
	assert(off.spawning === false && off.denyTools === undefined, "по умолчанию выключено");
});

await check("agents: bundled-агенты (реальный каталог) и приоритет project > bundled", () => {
	const defs = agents.discoverAgents(tmp, { projectDir: join(tmp, "nope1"), globalDir: join(tmp, "nope2"), bundledDir: agents.bundledAgentsDir() });
	for (const n of ["planner", "scout", "worker", "reviewer"]) {
		const d = defs.find((x) => x.name === n);
		assert(d, `bundled ${n} есть`);
		assert(d.source === "bundled", `source: ${d?.source}`);
	}
	const projectDir = join(tmp, "agents-bundled-project");
	mkdirSync(projectDir, { recursive: true });
	writeFileSync(join(projectDir, "worker.md"), "---\nname: worker\n---\nproject worker\n");
	const defs2 = agents.discoverAgents(tmp, { projectDir, globalDir: join(tmp, "nope2"), bundledDir: agents.bundledAgentsDir() });
	const worker = defs2.find((x) => x.name === "worker");
	assert(worker.source === "project" && worker.body.includes("project worker"), "project теньюет bundled");
});

await check("agents: buildChildToolAllowlist со spawning добавляет parent-тулзы", () => {
	const def = agents.parseAgentDefinition("---\nname: s2\ntools: read, bash\n---\nb\n", "s2", "project", "/x");
	const withSpawn = agents.buildChildToolAllowlist(def, undefined, { spawning: true });
	assert(withSpawn.includes("spawn_agent") && withSpawn.includes("resume_agent"), "parent-тулзы: " + withSpawn);
	assert(withSpawn.includes("agent_done"), "child-тулзы");
	assert(!agents.PARENT_TOOLS.includes("agent_done"), "PARENT_TOOLS не содержит child-тулзы");
});

// ── v2: launch script — spawning / deny-tools ──

await check("launch script: spawning=true — parent-ext у child, без exclude spawn-тулз, guard env", () => {
	const def = agents.parseAgentDefinition(
		"---\nname: boss\nspawning: true\ndeny-tools: edit\n---\nbody\n",
		"boss",
		"project",
		"/x",
	);
	const script = buildLaunchScript({
		r: makeRunning(),
		def,
		params: { task: "x" },
		childCwd: "/p",
		model: undefined,
		childSessionFile: "/s.jsonl",
		autoExit: true,
	});
	assert((script.match(/-e /g) || []).length === 2, "-e child + -e parent: " + (script.match(/-e /g) || []).length);
	assert(script.includes("PI_SUBAGENTS_SPAWNING=1"), "guard env");
	assert(script.includes("--exclude-tools edit"), "deny-tools в exclude: " + script);
	assert(!script.includes("spawn_agent,agents_list"), "parent-тулзы НЕ исключены");
});

await check("launch script: spawning + allowlist включает spawn-тулзы; deny-tools без spawning суммируется", () => {
	const def = agents.parseAgentDefinition(
		"---\nname: boss2\nspawning: true\ntools: read, bash\n---\nb\n",
		"boss2",
		"project",
		"/x",
	);
	const script = buildLaunchScript({ r: makeRunning(), def, params: { task: "x" }, childCwd: "/p", model: undefined, childSessionFile: "/s.jsonl", autoExit: true });
	assert(script.includes("--tools read,bash,spawn_agent,agents_list,interrupt_agent,resume_agent,agent_done,agent_ping"), "allowlist: " + script);

	const denyOnly = agents.parseAgentDefinition("---\nname: d\ndeny-tools: edit\n---\nb\n", "d", "project", "/x");
	const s2 = buildLaunchScript({ r: makeRunning(), def: denyOnly, params: { task: "x" }, childCwd: "/p", model: undefined, childSessionFile: "/s.jsonl", autoExit: true });
	assert(s2.includes("--exclude-tools spawn_agent,agents_list,interrupt_agent,resume_agent,edit"), "parent+deny: " + s2);
	assert((s2.match(/-e /g) || []).length === 1, "без spawning — только -e child: " + (s2.match(/-e /g) || []).length);
});

// ── след панели (pane id) для уборщика сирот ──

await check("pane record путь и цикл", () => {
	assert(paneRecordFile("/tmp/x/repro-a1.activity.json") === "/tmp/x/repro-a1.pane", "имя следа");
	const dir = mkdtempSync(join(tmpdir(), "sub-pane-"));
	const r = { id: "a1", activityFile: join(dir, "repro-a1.activity.json") };
	writePaneRecord(r, "%42");
	assert(readFileSync(join(dir, "repro-a1.pane"), "utf8").split("\n")[0] === "%42", "первая строка — pane id");
	writePaneRecord(r, "%43");
	assert(readFileSync(join(dir, "repro-a1.pane"), "utf8").split("\n")[0] === "%43", "повторная запись перезаписывает");
	dropPaneRecord(r);
	dropPaneRecord(r);
	assert(!existsSync(join(dir, "repro-a1.pane")), "удалено");
});

// ── уборщик панелей-сирот ──

// now-age = 1000 => метка написана при t=1000 с, допуск tmux даёт markSec = 1002
const CAND = (pane, over = {}) => orphanCandidate({
	paneId: "%1", nowMs: 1_300_000, ageMs: 300_000, graceMs: 120_000, selfPane: "%0",
	panes: new Map([["%1", { dead: false, cmd: "zsh", createdSec: 900, watched: false, ...pane }]]),
	isShell: isShellCmd,
	...over,
});

await check("orphan: оболочка вместо pi — кандидат", () => {
	assert(CAND({}), "оболочка старше grace");
	assert(CAND({ dead: true }), "pane_dead");
	assert(CAND({ cmd: "-zsh" }), "login-оболочка");
});

await check("orphan: живая панель, своя панель, старт — не кандидаты", () => {
	assert(!CAND({ cmd: "node" }), "живой pi не трогаем");
	assert(!CAND({ cmd: "vim" }), "неизвестный процесс считаем живым");
	assert(!CAND({ cmd: "zsh", createdSec: 1200 }), "панель НОВЕЕ следа — переиспользованный id, не наша");
	assert(CAND({ cmd: "zsh", createdSec: 1001 }), "панель на секунду старше метки — всё ещё наша (допуск tmux); без него уборщик резал бы своих");
	assert(!orphanCandidate({ paneId: "%0", nowMs: 1_300_000, ageMs: 300_000, graceMs: 120_000, selfPane: "%0", panes: new Map([["%0", { dead: false, cmd: "zsh", createdSec: 1 }]]), isShell: isShellCmd }), "свою панель не трогаем");
	assert(!orphanCandidate({ paneId: "%1", nowMs: 1_300_000, ageMs: 5_000, graceMs: ORPHAN_GRACE_MS, selfPane: "%0", panes: new Map([["%1", { dead: false, cmd: "zsh", createdSec: 1 }]]), isShell: isShellCmd }), "моложе grace — старт");
	assert(!orphanCandidate({ paneId: "%7", nowMs: 1_300_000, ageMs: 300_000, graceMs: 120_000, selfPane: "%0", panes: new Map([["%1", { dead: false, cmd: "zsh", createdSec: 1 }]]), isShell: isShellCmd }), "панели нет в снимке");
});

await check("orphan: в панель смотрят — не закрываем", () => {
	// оболочка старше grace, но в панель смотрит прикреплённый клиент
	assert(!CAND({ watched: true }), "watched — человек работает в панели, не трогаем");
	assert(CAND({ watched: false }), "тот же контент без взгляда — кандидат");
	assert(!CAND({ dead: true, watched: true }), "мёртвая, но под взглядом — всё равно не трогаем");
});

await check("orphan: живой ребёнок (bash → pi) под опекой не закрывается", () => {
	// инцидент 2026-12: запуск через `bash launch.sh` — tmux показывает cmd=bash,
	// а живой pi — потомок bash; уборщик принимал его за осиротевшую оболочку
	assert(!CAND({ cmd: "bash" }, { livePanes: new Set(["%1"]) }), "живой ребёнок под опекой — не кандидат");
	assert(!CAND({ dead: true }, { livePanes: new Set(["%1"]) }), "мёртвого опекаемого ловит watchTick, не уборщик");
	assert(CAND({ cmd: "bash" }), "тот же bash без опеки — сирота, закрывать как раньше");
	assert(CAND({ cmd: "bash" }, { livePanes: new Set(["%9"]) }), "в списке опеки другой id — кандидат");
});

await check("sweep: закрывает ровно сироту, битый след и след пропавшей панели", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-sweep-"));
	const old = (name, pane) => { const p = join(dir, name); writeFileSync(p, `${pane}\n`); utimesSync(p, new Date(0), new Date(0)); };
	old("repro-a1.pane", "%1");   // оболочка, след из 1970 => кандидат
	old("live-a2.pane", "%2");    // живой pi
	old("broken.pane", "не-pane"); // побитый след
	old("gone-a3.pane", "%9");    // панели нет в снимке
	const panes = new Map([["%1", { dead: false, cmd: "zsh", createdSec: 1 }], ["%2", { dead: false, cmd: "node", createdSec: 1 }]]);
	const calls = [];
	const closed = sweepPaneRecords(dir, panes, Date.now(), 120_000, "", isShellCmd, (id, _f, ageMs) => {
		calls.push(id);
		assert(typeof ageMs === "number" && ageMs > 0, "возраст доехал до проводки");
	});
	assert(closed.length === 1 && closed[0] === "%1" && calls.join() === "%1", `закрыта ровно %1, а не ${JSON.stringify(closed)}`);
	assert(!existsSync(join(dir, "repro-a1.pane")), "след закрытого снят");
	assert(existsSync(join(dir, "live-a2.pane")), "след живого остался");
	assert(existsSync(join(dir, "broken.pane")), "битый след не трогаем");
	assert(!existsSync(join(dir, "gone-a3.pane")), "след пропавшей панели убран молча");
	rmSync(dir, { recursive: true, force: true });
});

await check("sweep: close бросил — след остаётся", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-sweep-fail-"));
	const p = join(dir, "repro-a1.pane");
	writeFileSync(p, "%1\n");
	utimesSync(p, new Date(0), new Date(0));
	const panes = new Map([["%1", { dead: true, cmd: "zsh", createdSec: 1 }]]);
	const closed = sweepPaneRecords(dir, panes, Date.now(), 120_000, "", isShellCmd, () => { throw new Error("kill-pane упал"); });
	assert(closed.length === 0, "ничего не закрыто");
	assert(existsSync(p), "след остался — попробуем в следующий свип");
	rmSync(dir, { recursive: true, force: true });
});

await check("sweep: панель живого ребёнка под опекой — не трогать, без опеки — закрывать", () => {
	// проводка livePanes до orphanCandidate (инцидент: bash → живой pi, cmd=bash)
	const mk = () => {
		const dir = mkdtempSync(join(tmpdir(), "sub-sweep-live-"));
		const p = join(dir, "repro-a1.pane");
		writeFileSync(p, "%1\n");
		utimesSync(p, new Date(0), new Date(0));
		const panes = new Map([["%1", { dead: false, cmd: "bash", createdSec: 1, watched: false }]]);
		return { dir, p, panes };
	};
	const a = mk();
	const guarded = sweepPaneRecords(a.dir, a.panes, Date.now(), 120_000, "", isShellCmd, () => {}, new Set(["%1"]));
	assert(guarded.length === 0 && existsSync(a.p), "под опекой — закрытий ноль, след цел");
	const b = mk();
	const closed = sweepPaneRecords(b.dir, b.panes, Date.now(), 120_000, "", isShellCmd, () => {}, new Set());
	assert(closed.join() === "%1" && !existsSync(b.p), "без опеки — сирота закрыт как раньше");
	rmSync(a.dir, { recursive: true, force: true });
	rmSync(b.dir, { recursive: true, force: true });
});

await check("sweep: след на свежую панель (переиспользованный id) — след снят, закрытий ноль", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-sweep-foreign-"));
	const p = join(dir, "repro-a1.pane");
	writeFileSync(p, "%1\n");
	const t = new Date(Date.now() - 300_000);
	utimesSync(p, t, t); // след 5-минутной давности
	// та же %1, но СОЗДАНА сейчас => под следом сидит свежая чужая панель
	const panes = new Map([["%1", { dead: false, cmd: "zsh", createdSec: Math.floor(Date.now() / 1000), watched: false }]]);
	assert(trailPointsToForeignPane(panes.get("%1"), Date.now(), 300_000), "предикат сработал");
	const calls = [];
	const closed = sweepPaneRecords(dir, panes, Date.now(), 120_000, "", isShellCmd, (id) => calls.push(id));
	assert(closed.length === 0 && calls.length === 0, `закрытий не было, а то ${JSON.stringify(calls)}`);
	assert(!existsSync(p), "чужой след никогда не станет нашим — снят");
	rmSync(dir, { recursive: true, force: true });
});

await check("sweep: след из будущего (разъехались часы) и пустой след — панель не трогаем", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-sweep-skew-"));
	const future = join(dir, "future-a.pane");
	writeFileSync(future, "%1\n");
	const t = new Date(Date.now() + 600_000);
	utimesSync(future, t, t); // mtime в будущем: ageMs отрицательный
	writeFileSync(join(dir, "empty-a.pane"), "\n"); // оборванная запись: id нет
	const panes = new Map([["%1", { dead: false, cmd: "zsh", createdSec: Math.floor(Date.now() / 1000), watched: false }]]);
	const closed = sweepPaneRecords(dir, panes, Date.now(), 120_000, "", isShellCmd, () => { throw new Error("закрытия быть не должно"); });
	assert(closed.length === 0, "отрицательный возраст — не кандидат (иначе рестарт часов резал бы своих)");
	assert(existsSync(future) && existsSync(join(dir, "empty-a.pane")), "оба следа целы");
	rmSync(dir, { recursive: true, force: true });
});

await check("sweep: квота закрытий за свип", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-sweep-quota-"));
	const panes = new Map();
	for (let i = 1; i <= 7; i++) {
		const f = join(dir, `job-a${i}.pane`);
		writeFileSync(f, `%${i}\n`);
		utimesSync(f, new Date(0), new Date(0));
		panes.set(`%${i}`, { dead: false, cmd: "zsh", createdSec: 1, watched: false });
	}
	// та же квота, что в проводке: close бросает на исчерпании — на второй круг не заходим
	let quota = SWEEP_MAX_CLOSES;
	const closed = sweepPaneRecords(dir, panes, Date.now(), 120_000, "", isShellCmd, () => {
		if (quota-- <= 0) throw new Error("квота свипа исчерпана");
	});
	assert(closed.length === SWEEP_MAX_CLOSES, `закрыто ${closed.length}, ожидалось ${SWEEP_MAX_CLOSES}`);
	const left = readdirSync(dir).filter((f) => f.endsWith(".pane"));
	assert(left.length === 7 - SWEEP_MAX_CLOSES, `остаток следов ${left.length}, а не ${7 - SWEEP_MAX_CLOSES}`);
	rmSync(dir, { recursive: true, force: true });
});

await check("tmux: listPanes — один вызов и разбор снимка", async () => {
	const calls = [];
	const backend = createTmuxBackend({
		runner: (args) => { calls.push(args); return "%1|0|zsh|100|0|1|1|100\n%2|1|node|200|1|1|1|150\n%3|0|zsh||1|1|1\n%4|0|zsh||1|0|0|1790000000\n"; },
		env: { TMUX_PANE: "%0" },
	});
	const panes = await backend.listPanes();
	assert(calls.length === 1 && calls[0][0] === "list-panes" && calls[0].includes("-a"), `один list-panes -a, а не ${JSON.stringify(calls)}`);
	assert(panes.get("%1").cmd === "zsh" && panes.get("%1").dead === false && panes.get("%1").createdSec === 100, "%1 разобрана");
	assert(panes.get("%1").watched === false, "%1: клиент не прикреплён — не watched");
	assert(panes.get("%2").dead === true && panes.get("%2").createdSec === 200, "%2 мертва");
	assert(panes.get("%2").watched === true, "%2: прикреплён + активное окно + активная панель");
	assert(!panes.has("%3"), "пустой pane_created И пустой session_created — панель не верифицируема, в снимок не попала");
	// tmux 3.7: pane_created убрали (пусто у всех), возраст берётся из session_created
	assert(panes.get("%4")?.createdSec === 1790000000 && panes.get("%4")?.watched === false, "%4: tmux 3.7 — якорь session_created, панель не под взглядом");
	assert(calls[0].join(" ").includes("session_created"), "формат снимка запрашивает session_created");
	const empty = await createTmuxBackend({ runner: () => { throw new Error("нет tmux"); }, env: {} }).listPanes();
	assert(empty.size === 0, "tmux недоступен — пустая карта");
});

// ── v2: readChildUsage (инкрементальный сбор токенов/стоимости) ──

await check("session: readChildUsage — суммирование usage и инкрементальный offset", () => {
	const f = join(tmp, "usage.jsonl");
	writeFileSync(
		f,
		JSON.stringify({ type: "message", message: { role: "assistant", usage: { input: 100, output: 20, cacheRead: 5, totalTokens: 125, cost: { total: 0.01 } } } }) + "\n",
	);
	const r1 = session.readChildUsage(f, 0);
	assert(r1.usage.total === 125 && r1.usage.input === 100 && Math.abs(r1.usage.cost - 0.01) < 1e-9, "первый read");
	assert(r1.offset > 0, "offset сместился");
	const r2 = session.readChildUsage(f, r1.offset);
	assert(r2.usage.total === 0, "повтор без изменений — пусто");
	appendFileSync(
		f,
		JSON.stringify({ type: "message", message: { role: "assistant", usage: { input: 30, output: 7, totalTokens: 37, cost: { total: 0.002 } } } }) + "\n",
	);
	const r3 = session.readChildUsage(f, r2.offset);
	assert(r3.usage.total === 37 && Math.abs(r3.usage.cost - 0.002) < 1e-9, "дельта: " + JSON.stringify(r3.usage));
	// Частичная строка не читается до конца записи.
	appendFileSync(f, '{"type":"message","message":{"role":"assistant","usage":{"input":1');
	const r4 = session.readChildUsage(f, r3.offset);
	assert(r4.usage.total === 0, "partial line не учитывается");
	appendFileSync(f, ',"totalTokens":1}}}\n');
	const r5 = session.readChildUsage(f, r4.offset);
	assert(r5.usage.total === 1, "partial line дочитан");
});

// ── v2: smart shell-ready ──

await check("waitForShellReady: маркер промпта / таймаут / 0=skip", async () => {
	const seq = ["boot banner", "arkalaust@AORUS:~$"];
	let i = 0;
	const be = { captureTail: async () => seq[Math.min(i++, seq.length - 1)] + "\n" };
	const t0 = Date.now();
	const ok = await waitForShellReady(be, { kind: "pane", target: "%1" }, 5000, 20);
	assert(ok === true, "промпт найден");
	assert(Date.now() - t0 < 4000, "не дожидался полного таймаута");
	const busy = { captureTail: async () => "still working...\n" };
	assert((await waitForShellReady(busy, { kind: "pane", target: "%1" }, 200, 20)) === false, "таймаут -> false");
	assert((await waitForShellReady(be, { kind: "pane", target: "%1" }, 0, 20)) === false, "0 -> skip");
});

// ── v2: doctor report ──

await check("doctor: renderDoctorReport — маркировки и детали", () => {
	const rep = renderDoctorReport([
		{ name: "tmux binary", ok: true, detail: "tmux 3.6" },
		{ name: "pi inside tmux", ok: false, warn: true, detail: "not in tmux" },
		{ name: "broken" },
	]);
	assert(rep.includes("✓ tmux binary — tmux 3.6"), rep);
	assert(rep.includes("! pi inside tmux — not in tmux"), rep);
	assert(rep.includes("✗ broken"), rep);
});

await check("config: stallRepingTicks — default 30, env (включая 0)", () => {
	assert(DEFAULT_CONFIG.watchdog.stallRepingTicks === 30, "default: " + DEFAULT_CONFIG.watchdog.stallRepingTicks);
	let c = loadConfig({ cwd: tmp, env: { ...emptyEnv, PI_SUBAGENTS_STALL_REPING_TICKS: "0" }, globalFile: join(tmp, "nope-g.json"), projectFile: join(tmp, "nope-p.json") });
	assert(c.watchdog.stallRepingTicks === 0, "env 0 -> 0 (режим «один раз»): " + c.watchdog.stallRepingTicks);
	c = loadConfig({ cwd: tmp, env: { ...emptyEnv, PI_SUBAGENTS_STALL_REPING_TICKS: "7" }, globalFile: join(tmp, "nope-g.json"), projectFile: join(tmp, "nope-p.json") });
	assert(c.watchdog.stallRepingTicks === 7, "env 7 -> 7");
});

// ── v3: no-answer detector + resultText + stall reping ──

await check("child: lastAssistantHasText — текст/только-мысли/пусто", () => {
	assert(child.lastAssistantHasText([{ role: "assistant", content: [{ type: "thinking", thinking: "t" }] }]) === false, "только thinking -> false");
	assert(child.lastAssistantHasText([{ role: "assistant", content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "hi" }] }]) === true, "есть текст");
	assert(child.lastAssistantHasText([{ role: "assistant", content: [{ type: "text", text: "   " }] }]) === false, "белые символы -> false");
	assert(child.lastAssistantHasText([{ role: "assistant", content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "  (no response)" }] }]) === false, "pi-плейсхолдер (no response) -> false");
	assert(child.lastAssistantHasText([{ role: "user", content: "q" }, { role: "assistant" }]) === false, "без content -> false");
	assert(child.lastAssistantHasText([]) === false, "пусто");
	assert(child.lastAssistantHasText([{ role: "assistant", content: [{ type: "text", text: "old" }] }, { role: "user", content: "x" }]) === true, "последний assistant в списке");
});

await check("resultText: done без summary — явная пометка, ping/error без изменений", () => {
	const noAns = resultText("done", "x", undefined, undefined, undefined, "/s.jsonl");
	assert(noAns.includes("did not write a final answer"), noAns);
	assert(noAns.includes("resume_agent"), "подсказка resume");
	const ok = resultText("done", "x", "all good", undefined, undefined, "/s.jsonl");
	assert(ok.includes("all good") && ok.includes("finished (done)"), ok);
	const ping = resultText("ping", "x", undefined, { message: "help me" }, undefined, "/s.jsonl");
	assert(ping.includes("needs help: help me"), ping);
	const err = resultText("error", "x", undefined, undefined, "boom", "/s.jsonl");
	assert(err.includes("FAILED: boom"), err);
});

await check("nextStallAction: first / reping по интервалу / 0=один раз", () => {
	const cfg = { watchdog: { stallRepingTicks: 10 }, watch: { intervalMs: 1000 } };
	const now = 1_000_000;
	assert(nextStallAction({ stallPingSent: false }, now, cfg) === "first", "первый");
	const r = { stallPingSent: true, lastStallPingTs: now };
	assert(nextStallAction(r, now + 9_000, cfg) === "none", "до интервала — none");
	assert(nextStallAction(r, now + 10_000, cfg) === "reping", "интервал прошёл — reping");
	const once = { watchdog: { stallRepingTicks: 0 }, watch: { intervalMs: 1000 } };
	assert(nextStallAction({ stallPingSent: true, lastStallPingTs: now }, now + 999_999, once) === "none", "0 = один раз");
	assert(nextStallAction({ stallPingSent: true }, now + 999_999, cfg) === "reping", "нет lastStallPingTs — репинг");
});

await check("watchdog: shouldCheckSentinel — умер до первого снапшота (startTime-гейт) / stale > 2x", () => {
	const shouldCheckSentinel = ext.shouldCheckSentinel;
	const cfg = { watchdog: { snapshotStaleMs: 30_000 } };
	const now = 1_000_000;
	// Нет снапшота вообще (pi упал сразу, напр. «Model not found»): startTime-гейт.
	assert(shouldCheckSentinel({ lastSnapshot: undefined, startTime: now - 30_001 }, now, cfg) === true, "нет снапшота, прождал staleMs -> true (sentinel __SUBAGENT_EXIT_1 будет доставлен)");
	assert(shouldCheckSentinel({ lastSnapshot: undefined, startTime: now - 1_000 }, now, cfg) === false, "только что запущен -> false (не махать capture-pane каждые тики)");
	assert(shouldCheckSentinel({ lastSnapshot: undefined, startTime: now - 30_000 }, now, cfg) === false, "ровно staleMs — строго >");
	// Снапшот есть: прежний порог 2x.
	assert(shouldCheckSentinel({ lastSnapshot: { ts: now - 60_001 }, startTime: 0 }, now, cfg) === true, "stale > 2x -> true");
	assert(shouldCheckSentinel({ lastSnapshot: { ts: now - 45_000 }, startTime: 0 }, now, cfg) === false, "stale < 2x -> false");
});

await check("resume: findStaleResumedEntry — та же sessionFile, не finished, id !== newId", () => {
	const findStaleResumedEntry = ext.findStaleResumedEntry;
	const entries = [
		{ id: "old", sessionFile: "/s.jsonl", finished: false },
		{ id: "fin", sessionFile: "/s.jsonl", finished: true },
		{ id: "other", sessionFile: "/s2.jsonl", finished: false },
	];
	assert(findStaleResumedEntry(entries, "/s.jsonl", "new")?.id === "old", "находит старую запись с тем же sessionFile");
	assert(findStaleResumedEntry(entries, "/s3.jsonl", "new") === undefined, "другой sessionFile — не находит");
	assert(findStaleResumedEntry([{ id: "fin", sessionFile: "/s.jsonl", finished: true }], "/s.jsonl", "new") === undefined, "finished — не находит");
	assert(findStaleResumedEntry([{ id: "new", sessionFile: "/s.jsonl", finished: false }], "/s.jsonl", "new") === undefined, "id совпадает — не находит");
	assert(findStaleResumedEntry([], "/s.jsonl", "new") === undefined, "пусто — undefined");
});

// ── widget ──

await check("widget: рамка — все строки одной ширины (любой count)", () => {
	const mk = (i) => ({
		id: `id${i}`, name: `agent-${i}`, agent: "scout", task: "t",
		surface: { kind: "pane", target: `%${i}` }, sessionFile: "/s", activityFile: "/a", launchScript: "/l",
		startTime: i, autoExit: true, interactive: false, phase: "active", stallPingSent: false, finished: false,
	});
	const widthOf = (s) => [...s].length;
	for (const n of [1, 2, 3, 5]) {
		const lines = ext.widgetLines(Array.from({ length: n }, (_, i) => mk(i)));
		assert(lines && lines.length === n + 2, `lines for ${n}: ${lines?.length}`);
		const widths = lines.map(widthOf);
		assert(widths.every((w) => w === widths[0]), `uniform width for ${n}: ${widths.join(",")}`);
		assert(widths[0] === 64, `width 64: ${widths[0]}`);
	}
});

// ── sandbox-мост: дети стартуют без расширений → спавн в песочнице блокируется ──

await check("sandbox gate: spawn_agent/resume_agent блокируются при активной песочнице", async () => {
	const handlers = {};
	const api = {
		handlers,
		on: (event, fn) => { handlers[event] = fn; },
		registerFlag: () => {},
		registerTool: () => {},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		getFlag: () => false,
	};
	ext.default(api);
	const h = handlers.tool_call;
	assert(h, "у subagents нет обработчика tool_call");
	const ctx = { hasUI: false, cwd: tmp, ui: { notify: () => {}, setStatus: () => {} } };

	sandboxState.registerSandboxProbe(() => true);
	const spawn = await h({ toolName: "spawn_agent", input: { task: "x" } }, ctx);
	assert(spawn?.block === true, "spawn_agent не заблокирован при активной песочнице: " + JSON.stringify(spawn));
	assert(/--no-extensions/.test(spawn.reason) && /песочниц/i.test(spawn.reason), "reason непонятный: " + spawn.reason);
	const resume = await h({ toolName: "resume_agent", input: { sessionPath: "/x.jsonl" } }, ctx);
	assert(resume?.block === true, "resume_agent не заблокирован при активной песочнице: " + JSON.stringify(resume));
	// чужие инструменты обработчик не трогает даже с изоляцией
	assert((await h({ toolName: "bash", input: { command: "ls" } }, ctx)) === undefined, "заблокирован bash");

	sandboxState.registerSandboxProbe(() => false);
	assert((await h({ toolName: "spawn_agent", input: { task: "x" } }, ctx)) === undefined, "spawn заблокирован без песочницы");
	assert((await h({ toolName: "resume_agent", input: { sessionPath: "/x.jsonl" } }, ctx)) === undefined, "resume заблокирован без песочницы");
	// нет предиката (sandbox не загружен) = не блокируем; возвращаем выключенный,
	// чтобы не оставить сбойный probe для последующих проверок
	sandboxState.registerSandboxProbe(() => false);
});

// ── cleanup ──

rmSync(tmp, { recursive: true, force: true });

await check("след: строка 1 — панель, строка 2 — pid родителя; свип читает такие следы", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-trail-pid-"));
	const af = join(dir, "x.activity.json");
	writePaneRecord({ activityFile: af }, "%42");
	const raw = readFileSync(paneRecordFile(af), "utf8").trim().split("\n");
	assert(raw[0] === "%42", `первая строка ${raw[0]}`);
	assert(/^\d+$/.test(raw[1] ?? "") && Number(raw[1]) === process.pid, `pid-строка: ${JSON.stringify(raw[1])}`);
	utimesSync(paneRecordFile(af), new Date(0), new Date(0));
	const panes = new Map([["%42", { dead: false, cmd: "zsh", createdSec: 1, watched: false }]]);
	const closed = sweepPaneRecords(dir, panes, Date.now(), 120_000, "", isShellCmd, () => true);
	assert(closed.join() === "%42", `pid-след разобран свипом, closed=${JSON.stringify(closed)}`);
	rmSync(dir, { recursive: true, force: true });
});

await check("foreign-следы: мёртвый родитель закрыт, живой и без-pid — не тронуты", () => {
	const root = mkdtempSync(join(tmpdir(), "sub-foreign-"));
	const mkTrail = (name, pane, pid) => {
		const d = join(root, name.split("-")[0]);
		mkdirSync(d, { recursive: true });
		const f = join(d, `${name}.pane`);
		writeFileSync(f, pid === undefined ? `${pane}\n` : `${pane}\n${pid}\n`);
		utimesSync(f, new Date(0), new Date(0));
		return f;
	};
	const tDead = mkTrail("dead-job-a1", "%1", 999999);
	const tAlive = mkTrail("alive-job-b1", "%2", process.pid);
	const tLegacy = mkTrail("legacy-job-c1", "%3");
	mkdirSync(join(root, "self"), { recursive: true });
	const panes = new Map([
		["%1", { dead: false, cmd: "zsh", createdSec: 1, watched: false }],
		["%2", { dead: false, cmd: "zsh", createdSec: 1, watched: false }],
		["%3", { dead: false, cmd: "zsh", createdSec: 1, watched: false }],
	]);
	const calls = [];
	const closed = sweepForeignTrails(
		root,
		"self",
		panes,
		Date.now(),
		120_000,
		"",
		isShellCmd,
		(pid) => pid === process.pid,
		new Set(),
		(id, _f, ageMs) => {
			calls.push(id);
			assert(typeof ageMs === "number" && ageMs > 0, "возраст доехал");
			return true;
		},
	);
	assert(closed.join() === "%1", `закрыт только мёртвый родитель: ${JSON.stringify(closed)}`);
	assert(!existsSync(tDead), "след мёртвого снят (close=true)");
	assert(existsSync(tAlive) && existsSync(tLegacy), "живой родитель и legacy-формат — следы целы");
	rmSync(root, { recursive: true, force: true });
});

await check("tmux: batchStatus при сбое tmux бросает, а не возвращает «все мертвы»", async () => {
	const { runner } = fakeRunner({ "list-panes": new Error("tmux down") });
	const be = createTmuxBackend({ runner, env: { TMUX: "x" } });
	let threw = false;
	try {
		await be.batchStatus([{ kind: "pane", target: "%1" }]);
	} catch {
		threw = true;
	}
	assert(threw, "сбой exec обязан всплыть: молчаливый all-false убивает живые панели");
});

await check("sidecar: чтение НЕ удаляет файл; unlink — отдельный шаг", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-sidecar-"));
	const sf = join(dir, "s.jsonl");
	writeFileSync(`${sf}.exit`, JSON.stringify({ type: "done", exitCode: 0 }));
	const sc = readExitSidecar(sf);
	assert(sc && sc.type === "done", "сайдкар прочитан");
	assert(existsSync(`${sf}.exit`), "после чтения файл цел — удаление только после успешной обработки");
	unlinkExitSidecar(sf);
	assert(!existsSync(`${sf}.exit`), "явный unlink удаляет");
	rmSync(dir, { recursive: true, force: true });
});

await check("sweep: close вернул false (панель жива) — след остаётся", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-sweep-keep-"));
	const p = join(dir, "job-a1.pane");
	writeFileSync(p, "%1\n");
	utimesSync(p, new Date(0), new Date(0));
	const panes = new Map([["%1", { dead: false, cmd: "zsh", createdSec: 1, watched: false }]]);
	const closed = sweepPaneRecords(dir, panes, Date.now(), 120_000, "", isShellCmd, () => false);
	assert(closed.length === 0 && existsSync(p), `close подтверждён не будет — след должен остаться, closed=${JSON.stringify(closed)}`);
	rmSync(dir, { recursive: true, force: true });
});

await check("handoff: tmux new-session синхронно; сбой — без shutdown, успех — с env-guard", () => {
	const dir = mkdtempSync(join(tmpdir(), "sub-handoff-"));
	const log = join(dir, "log");
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const shim = join(bin, "tmux");
	writeFileSync(
		shim,
		`#!/bin/sh\necho "ARGS:$* ENV:\${PI_SUBAGENTS_TMUX_HANDOFF:-none}" >> "${log}"\n[ "$HANDOFF_FAIL" = 1 ] && exit 1\nexit 0\n`,
	);
	chmodSync(shim, 0o755);
	const mk = (fail) => {
		let shutdown = false;
		const notes = [];
		process.env.PATH = `${bin}:${process.env.PATH}`;
		process.env.HANDOFF_FAIL = fail ? "1" : "";
		try {
			runTmuxHandoff(
				{ ui: { notify: (t) => notes.push(t) }, shutdown: () => { shutdown = true; }, sessionManager: { getSessionFile: () => null } },
				{ tmux: { sessionName: "pi-handoff-test", sessionCommand: "pi --session /tmp/x.jsonl", handoff: "ask" } },
			);
		} finally {
			process.env.PATH = process.env.PATH.replace(`${bin}:`, "");
		}
		return { shutdown, notes };
	};
	const fail = mk(true);
	assert(!fail.shutdown && fail.notes.some((n) => /handoff failed/i.test(n)), `сбой tmux: shutdown запрещён, notes=${JSON.stringify(fail.notes)}`);
	const ok = mk(false);
	const logTxt = existsSync(log) ? readFileSync(log, "utf8") : "";
	assert(ok.shutdown, "успех: shutdown вызван");
	assert(/ARGS:[^\n]*new-session -d -A/.test(logTxt), `tmux вызван с new-session -d -A: ${logTxt}`);
	assert(/ENV:1/.test(logTxt), `guard-env проброшен ребёнку: ${logTxt}`);
	rmSync(dir, { recursive: true, force: true });
});

// ── v4: surface policy, worktree, timeout, headless, recent ──
// (общий `tmp` выше уже удалён — свой каталог)
const tmp4 = mkdtempSync(join(tmpdir(), "subagents-v4-"));

await check("config: surface default + scalar из файла + env + валидация", () => {
	assert(DEFAULT_CONFIG.surface === "auto", "surface default auto");
	const file = join(tmp4, "surface.json");
	writeFileSync(file, JSON.stringify({ surface: "headless" }));
	assert(loadConfig({ cwd: tmp4, env: emptyEnv, globalFile: file, projectFile: file }).surface === "headless", "top-level scalar из файла не теряется");
	assert(loadConfig({ cwd: tmp4, env: { PI_SUBAGENTS_SURFACE: "tmux" }, globalFile: file }).surface === "tmux", "env поверх файла");
	const bad = join(tmp4, "surface-bad.json");
	writeFileSync(bad, JSON.stringify({ surface: "wez" }));
	assert(loadConfig({ cwd: tmp4, env: emptyEnv, globalFile: bad }).surface === "auto", "невалидное значение -> default");
});

await check("config: maxRuntimeMs default 0 (выкл), env, мусор -> default", () => {
	assert(DEFAULT_CONFIG.limits.maxRuntimeMs === 0, "default 0");
	assert(loadConfig({ cwd: tmp4, env: { PI_SUBAGENTS_MAX_RUNTIME_MS: "0" } }).limits.maxRuntimeMs === 0, "0 — валидное «выкл»");
	assert(loadConfig({ cwd: tmp4, env: { PI_SUBAGENTS_MAX_RUNTIME_MS: "60000" } }).limits.maxRuntimeMs === 60000, "env");
	const bad = join(tmp4, "mrt-bad.json");
	writeFileSync(bad, JSON.stringify({ limits: { maxRuntimeMs: -5 } }));
	assert(loadConfig({ cwd: tmp4, env: emptyEnv, globalFile: bad }).limits.maxRuntimeMs === 0, "отрицательное -> default");
});

await check("selectBackend: auto внутри/вне tmux, strict, interactive-warn", () => {
	const sb = ext.selectBackend;
	assert(sb({ surface: "auto", interactive: false, inTmux: true }).backendId === "tmux", "auto в tmux -> панель");
	const outside = sb({ surface: "auto", interactive: false, inTmux: false });
	assert(outside.backendId === "headless" && !outside.warn, "auto вне tmux -> headless без warning");
	const inter = sb({ surface: "auto", interactive: true, inTmux: false });
	assert(inter.backendId === "headless" && inter.warn, "interactive вне tmux -> headless + warn");
	assert(sb({ surface: "tmux", interactive: false, inTmux: false }).backendId === "tmux", "strict tmux не фолбечится");
	assert(sb({ surface: "headless", interactive: true, inTmux: true }).backendId === "headless", "strict headless не открывает панель");
});

await check("planWorktree: соседний каталог + уникальная ветка", () => {
	const p = ext.planWorktree({ repoRoot: "/w/my.repo", slug: "plan-worker", id: "ab12cd34" });
	assert(p.path === join("/w", "my.repo.worktrees", "plan-worker-ab12cd34"), `path: ${p.path}`);
	assert(p.branch === "subagent/plan-worker-ab12cd34", `branch: ${p.branch}`);
});

await check("createWorktree: точная команда git; сбой пробрасывается", () => {
	const calls = [];
	ext.createWorktree({ path: "/w/repo.worktrees/x-1", branch: "subagent/x-1" }, "/w/repo", (args) => calls.push(args.join(" ")));
	assert(calls[0] === "-C /w/repo worktree add -b subagent/x-1 /w/repo.worktrees/x-1 HEAD", `args: ${calls[0]}`);
	let threw = false;
	try {
		ext.createWorktree({ path: "/p", branch: "b" }, "/r", () => { throw new Error("not a git repository"); });
	} catch (e) {
		threw = /not a git repository/.test(e.message);
	}
	assert(threw, "ошибка git пробрасывается вверх");
});

await check("launch script: PI_SUBAGENTS_PARENT_PID только для headless", () => {
	const plain = buildLaunchScript({ r: makeRunning(), def: undefined, params: { task: "x" }, childCwd: "/p", model: undefined, childSessionFile: "/s.jsonl", autoExit: true });
	assert(!plain.includes("PI_SUBAGENTS_PARENT_PID"), "без parentPid — нет переменной");
	const headless = buildLaunchScript({ r: makeRunning(), def: undefined, params: { task: "x" }, childCwd: "/p", model: undefined, childSessionFile: "/s.jsonl", autoExit: true, parentPid: 4321 });
	assert(headless.includes("PI_SUBAGENTS_PARENT_PID=4321"), "headless — pid в env-префиксе");
});

await check("nextTimeoutAction: none -> escape -> kill по grace", () => {
	const t = ext.nextTimeoutAction;
	const t0 = 1_000_000;
	assert(t({ startTime: t0 }, t0, 0, 15000) === "none", "maxRuntimeMs=0 -> выкл");
	assert(t({ startTime: t0 }, t0 + 59_000, 60_000, 15000) === "none", "до лимита");
	assert(t({ startTime: t0 }, t0 + 60_000, 60_000, 15000) === "escape", "на лимите — escape");
	assert(t({ startTime: t0, timeoutEscalatedTs: t0 + 60_000 }, t0 + 70_000, 60_000, 15000) === "none", "grace ещё идёт");
	assert(t({ startTime: t0, timeoutEscalatedTs: t0 + 60_000 }, t0 + 75_000, 60_000, 15000) === "kill", "grace истёк — kill");
});

await check("pickSummary: явный summary > последний текст; пустышка -> fallback", () => {
	const lines = [JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "last message" }] } })];
	assert(ext.pickSummary({ summary: "  явный отчёт  " }, lines) === "явный отчёт", "summary с приоритетом и trim");
	assert(ext.pickSummary({ summary: "   " }, lines) === "last message", "пустой summary -> fallback");
	assert(ext.pickSummary(undefined, lines) === "last message", "без summary — как раньше");
	assert(ext.pickSummary(undefined, []) === undefined, "пустой лог -> undefined");
});

await check("resultText: error — одна точка после сообщения (хвостовая не дублируется)", () => {
	const t = ext.resultText("error", "x", undefined, undefined, "Killed via kill_agent.", "/s.jsonl");
	assert(t.includes("FAILED: Killed via kill_agent. Session:"), `без «..»: ${t}`);
});

await check("readExitSidecar: done с summary проходит валидацию", () => {
	const f = join(tmp4, "sidecar-summary.jsonl");
	writeFileSync(f, "");
	writeFileSync(`${f}.exit`, JSON.stringify({ type: "done", exitCode: 0, summary: "готово, тесты зелёные" }));
	const sc = readExitSidecar(f);
	assert(sc && sc.type === "done" && sc.summary === "готово, тесты зелёные", "summary доезжает до родителя");
	unlinkExitSidecar(f);
});

await check("fork-fallback: итог не утекает в скопированный родительский диалог (живой баг)", () => {
	const f = join(tmp4, "fork-leak.jsonl");
	writeFileSync(f, [
		JSON.stringify({ type: "session", id: "child", cwd: "/tmp" }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ФРАЗА РОДИТЕЛЯ" }] } }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "agent_done", arguments: {} }] } }),
	].join("\n") + "\n");
	const all = readFileSync(f, "utf8").split("\n");
	// старая поломка: без forkBase fallback находит текст родителя из seed'а
	assert(ext.pickSummary({ type: "done", exitCode: 0 }, all) === "ФРАЗА РОДИТЕЛЯ", "без среза утекает родитель (репро)");
	// как читает completion.ts: forkBase = 1 шапка + N копий; своих текстов нет -> undefined -> noSummary
	const forkBase = 2;
	assert(ext.pickSummary({ type: "done", exitCode: 0 }, all.slice(forkBase)) === undefined, "срез по forkBase: своих нет -> noSummary");
});

await check("headless: sendCommand -> pid-поверхность; isAlive/batchStatus по pid", async () => {
	const script = join(tmp4, "hl.launch.sh");
	writeFileSync(script, "#!/bin/bash\ntrue\n");
	const spawned = [];
	const backend = createHeadlessBackend({
		spawnFn: (cmd, args, opts) => {
			spawned.push({ cmd, args, opts });
			return { pid: 424242, unref() {}, on() {} };
		},
		killFn: (pid) => {
			if (pid === 424242 || pid === -424242) return; // «наш живой»
			const e = new Error("no such process");
			e.code = "ESRCH";
			throw e;
		},
	});
	const surface = await backend.createSurface({ name: "x" });
	assert(surface.kind === "process" && surface.target === "", "до запуска target пуст");
	await backend.sendCommand(surface, script);
	assert(surface.target === "424242", `target=pid: ${surface.target}`);
	assert(spawned[0].cmd === "bash" && spawned[0].args[0] === script && spawned[0].opts.detached === true, `spawn bash ${script} detached`);
	assert(existsSync(`${script}.log`), "лог создан рядом со скриптом");
	assert(await backend.isAlive(surface), "жив по pid");
	assert(!await backend.isAlive({ kind: "process", target: "999999" }), "чужой pid мёртв");
	const batch = await backend.batchStatus([surface, { kind: "process", target: "999999" }]);
	assert(batch.get("424242") === true && batch.get("999999") === false, "батч по pid");
	// captureTail читает лог (сентинел-фолбэк)
	writeFileSync(`${script}.log`, "line1\n__SUBAGENT_EXIT_0\n");
	const tail = await backend.captureTail(surface, 5);
	assert(tail.includes("__SUBAGENT_EXIT_0"), `хвост лога: ${tail}`);
	// sendEscape/close шлют сигнал группе
	const signals = [];
	const b2 = createHeadlessBackend({ killFn: (pid, sig) => { signals.push(`${pid}:${sig}`); } });
	const s2 = { kind: "process", target: "555" };
	await b2.sendEscape(s2);
	await b2.close(s2);
	assert(signals.join(",") === "-555:SIGINT,-555:SIGTERM", `сигналы группе: ${signals}`);
	assert((await backend.probe()).ok, "headless probe всегда ok");
	assert((await backend.listPanes()).size === 0, "нет панелей — уборщик молчит");
});

await check("tailFile: окно хвоста, побитый файл — пусто", () => {
	const f = join(tmp4, "tail.txt");
	writeFileSync(f, Array.from({ length: 200 }, (_, i) => `l${i}`).join("\n") + "\n");
	const t = tailFile(f, 3);
	assert(t === "l197\nl198\nl199", `3 последние: ${JSON.stringify(t)}`);
	assert(tailFile(join(tmp4, "nope.txt"), 5) === "", "нет файла — пусто");
});

await check("worktree live: git worktree add на реальном репо, ветка от HEAD", async () => {
	const { execFileSync } = await import("node:child_process");
	const repo = join(tmp4, "repo");
	mkdirSync(repo, { recursive: true });
	const g = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
	g("init", "-b", "main");
	writeFileSync(join(repo, "f"), "1");
	g("add", "f");
	g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init");
	const plan = ext.planWorktree({ repoRoot: repo, slug: "worker", id: "live1" });
	ext.createWorktree(plan, repo);
	assert(existsSync(join(plan.path, "f")), "файлы HEAD в worktree");
	const branch = execFileSync("git", ["-C", plan.path, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
	assert(branch === plan.branch, `ветка ${branch}`);
	// работа в worktree не видна основному дереву
	writeFileSync(join(plan.path, "new"), "x");
	assert(!existsSync(join(repo, "new")), "общее дерево не тронуто");
});

await check("headless live: реальный spawn, exit-код по сентинелу, смерть по pid", async () => {
	const script = join(tmp4, "live.launch.sh");
	writeFileSync(script, "#!/bin/bash\nsleep 1\necho \"__SUBAGENT_EXIT_0\"\n");
	const backend = createHeadlessBackend();
	const surface = await backend.createSurface({ name: "live" });
	await backend.sendCommand(surface, script);
	assert(/^\d+$/.test(surface.target), "pid назначен");
	assert(await backend.isAlive(surface), "жив во время сна");
	const deadline = Date.now() + 15_000;
	while (await backend.isAlive(surface) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
	assert(!(await backend.isAlive(surface)), "процесс завершился");
	const tail = await backend.captureTail(surface, 10);
	assert(/__SUBAGENT_EXIT_0/.test(tail), `сентинел в логе: ${tail}`);
	// SIGTERM группе: живой сон должен умереть
	const s2script = join(tmp4, "live2.launch.sh");
	writeFileSync(s2script, "#!/bin/bash\nsleep 30\n");
	const s2 = await backend.createSurface({ name: "live2" });
	await backend.sendCommand(s2, s2script);
	assert(await backend.isAlive(s2), "второй жив");
	await backend.close(s2);
	const d2 = Date.now() + 5_000;
	while (await backend.isAlive(s2) && Date.now() < d2) await new Promise((r) => setTimeout(r, 50));
	assert(!(await backend.isAlive(s2)), "SIGTERM убил группу");
});

await check("child: мёртвый родитель (headless-сторож) — ребёнок выходит, живой — работает", async () => {
	const { spawn: nodeSpawn2 } = await import("node:child_process");
	// надёжно мёртвый pid: короткий сон, дождаться выхода
	const dead = nodeSpawn2("sleep", ["0"]);
	await new Promise((r) => dead.on("exit", r));
	const script = [
		"import { createJiti } from 'jiti';",
		"import { join } from 'node:path';",
		"const j = createJiti(join(process.cwd(), 'package.json'), { cache: false });",
		"const m = j(join(process.cwd(), 'extensions/subagents/child.ts'));",
		"const handlers = {};",
		"const pi = { on: (e, fn) => { handlers[e] = fn; }, registerTool: () => {} };",
		"m.default(pi);",
		"handlers.session_start({}, { sessionManager: { getSessionFile: () => '/tmp/x.jsonl' } });",
		"console.log('ALIVE');",
	].join("\n");
	const run = (pid) => new Promise((resolve) => {
		const p = nodeSpawn2(process.execPath, ["--input-type=module", "-e", script], {
			env: { ...process.env, PI_SUBAGENTS_CHILD_ID: "w1", PI_SUBAGENTS_PARENT_PID: String(pid), PI_SUBAGENTS_ACTIVITY_FILE: join(tmp4, "w1.activity.json"), PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR },
		});
		let out = "";
		p.stdout.on("data", (d) => { out += d; });
		p.on("exit", (code) => resolve({ code, out }));
	});
	const deadRes = await run(dead.pid);
	assert(deadRes.code === 0 && !deadRes.out.includes("ALIVE"), `мёртвый родитель: выход без ALIVE (code=${deadRes.code}, out=${JSON.stringify(deadRes.out)})`);
	const alive = nodeSpawn2("sleep", ["3"]);
	const aliveRes = await run(alive.pid);
	alive.kill();
	assert(aliveRes.out.includes("ALIVE") && aliveRes.code === 0, `живой родитель: обычный путь (${JSON.stringify(aliveRes.out)})`);
});

await check("launch script: headless — --print (нет TTY), pane — интерактив", () => {
	const headless = buildLaunchScript({ r: makeRunning(), def: undefined, params: { task: "x" }, childCwd: "/p", model: undefined, childSessionFile: "/s.jsonl", autoExit: true, parentPid: 1, print: true });
	assert(/pi [^\n]*--print/.test(headless), `--print в headless: ${headless.split("\n")[3]?.slice(0, 160)}`);
	// print-флаг окружения: child.ts по нему НЕ зовёт ctx.shutdown() (abort-путь
	// в --print сносит группу процессов до echo sentinel — живой прогон 2026-12-28)
	assert(headless.includes("PI_SUBAGENTS_PRINT=1"), "env PI_SUBAGENTS_PRINT для print-детей");
	const pane = buildLaunchScript({ r: makeRunning(), def: undefined, params: { task: "x" }, childCwd: "/p", model: undefined, childSessionFile: "/s.jsonl", autoExit: true });
	assert(!pane.includes("--print") && !pane.includes("PI_SUBAGENTS_PRINT"), "pane без print-флага");
});

await check("regression: session_shutdown(quit) не падает (closesSurfacesOnShutdown импортирован)", async () => {
	// Живой прогон 2026-12-28: после разбиения на модули функция использовалась в
	// index.ts, но была только реэкспортирована — ReferenceError на каждом выходе из pi.
	const handlers = {};
	const piStub = {
		on: (ev, fn) => { handlers[ev] = fn; }, registerTool: () => {}, registerCommand: () => {}, registerFlag: () => {},
		registerMessageRenderer: () => {}, getFlag: () => false,
	};
	ext.default(piStub);
	assert(typeof handlers.session_shutdown === "function", "хендлер зарегистрирован");
	handlers.session_shutdown({ reason: "quit" }, { ui: { notify: () => {} } });
});

await check("kill_agent зарегистрирован (5 инструментов родителя)", () => {
	const tools = [];
	const piStub = {
		on: () => {}, registerTool: (def) => tools.push(def), registerCommand: () => {}, registerFlag: () => {},
		registerMessageRenderer: () => {}, getFlag: () => false,
	};
	ext.default(piStub);
	const names = tools.map((t) => t.name);
	assert(names.includes("kill_agent"), `kill_agent в реестре: ${names}`);
	for (const n of ["spawn_agent", "agents_list", "interrupt_agent", "resume_agent"]) assert(names.includes(n), `не сломано: ${n}`);
});

await check("recent: cap реестра результатов", () => {
	const { pushRecent, recent: reg, RECENT_CAP } = ext;
	const start = reg.length;
	for (let i = 0; i < RECENT_CAP + 5; i++) pushRecent({ status: "done", name: `n${i}`, id: `i${i}`, exitCode: 0, elapsedMs: 1, sessionFile: "/s.jsonl" });
	assert(reg.length === RECENT_CAP, `cap ${RECENT_CAP}: ${reg.length}`);
	assert(reg[reg.length - 1].name === `n${RECENT_CAP + 4}`, "старые вытесняются");
});

await check("renderStatusReport: running + recent + worktree", () => {
	const rpt = ext.renderStatusReport(
		[{ ...makeRunning(), finished: false, backendId: "headless", worktree: { path: "/w/x.wt/a-1", branch: "subagent/a-1" } }],
		[{ status: "error", name: "Old", id: "o1", exitCode: 1, elapsedMs: 65_000, sessionFile: "/s/old.jsonl", errorMessage: "crash" }],
	);
	assert(/Scout: Auth/.test(rpt) && /headless/.test(rpt) && /subagent\/a-1/.test(rpt), `running-строка: ${rpt}`);
	assert(/Last results \(1\)/.test(rpt) && /error  Old/.test(rpt) && /crash/.test(rpt), `recent-строка: ${rpt}`);
});

console.log(results.join("\n"));
rmSync(tmp4, { recursive: true, force: true });
const failed = results.filter((r) => r.startsWith("FAIL"));
process.exit(failed.length ? 1 : 0);
