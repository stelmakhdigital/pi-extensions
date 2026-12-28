/**
 * Subagents — asynchronous sub-agent management for pi.
 * Surfaces: tmux pane (inside tmux) or detached headless process (outside);
 * policy: `surface: auto|tmux|headless` (state.ensureBackend + spawn.selectBackend).
 *
 * Parent side (this file + sibling modules):
 * - tools: spawn_agent, agents_list, interrupt_agent, kill_agent, resume_agent
 * - command: /spawn [agent] <task...>
 * - live widget with per-agent status (starting/active/waiting/stalled)
 * - watchdog driven by child-written activity snapshots (+ maxRuntimeMs escalation)
 * - completion via `.exit` sidecar (fast path) / surface loss (crash path)
 * - results steered back as a styled custom message
 * - optional tmux handoff at startup (opt-in: config tmux.handoff ask/auto)
 *
 * Module split (без изменения поведения, только раскладка):
 * - prompts.ts — константы промптов; util.ts — чистые хелперы/форматтеры
 * - state.ts — общее состояние (running/recent/ctx/config/backends/pi); watch.ts — чистые
 *   политики watchdog; orphans.ts — след панели и уборщик сирот; completion.ts —
 *   сайдкары и finishSubagent; spawn.ts — launch-скрипт и spawnAgentInternal;
 *   handoff.ts — переезд в tmux; render.ts — виджет и отчёт doctor.
 * Здесь остаются: регистрация tools/commands, watch-цикл, session-lifecycle, doctor.
 *
 * Child side lives in child.ts (loaded with `pi -e`); the parent registers
 * nothing in child sessions (PI_SUBAGENTS_CHILD_ID guard) — recursive spawns
 * are impossible by construction.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { RunningSubagent, SubagentResultDetails } from "./types.ts";
import { globalConfigPath, isDisabled, loadConfig, projectConfigPath, type SubagentsConfig } from "./config.ts";
import { discoverAgents, resolveAgent } from "./agents.ts";
import { EMPTY_CHILD_USAGE, lastAssistantText, readChildUsage } from "./session.ts";
import { artifactDir, ensureBackend, getBackend, getConfig, getCtx, getPi, running, setConfig, setCtx, setPi } from "./state.ts";
import { EXIT_SENTINEL_RE, ITERATE_PROMPT, PHASE_FALLBACK_PROMPTS } from "./prompts.ts";
import { classifyPhase, nextStallAction, nextTimeoutAction, shouldCheckSentinel, TIMEOUT_KILL_GRACE_MS } from "./watch.ts";
import { dropPaneRecord, sweepOrphanPanes } from "./orphans.ts";
import { finishSubagent, readLinesSafe, readSnapshot, readExitSidecar, unlinkExitSidecar, recent, RESULT_CUSTOM_TYPE } from "./completion.ts";
import { invalidateWidget, renderDoctorReport, renderStatusReport, updateWidget, type DoctorCheck } from "./render.ts";
import { HANDOFF_GUARD_ENV, maybeHandoff, closesSurfacesOnShutdown } from "./handoff.ts";
import { isDisabledFlag, setSpawnHooks, spawnAgentInternal, type SpawnParams } from "./spawn.ts";
import { execFileAsync, formatElapsedMs, formatTokens } from "./util.ts";
import { sandboxIsolates } from "../sandbox-state.ts";

const REPORT_CUSTOM_TYPE = "subagents.report";

// ── module state (single pi process = one parent session at a time) ──

let watchTimer: NodeJS.Timeout | undefined;
let tickCount = 0;

/** Uniform tool-result details type so TS infers a single TDetails per tool. */
interface ToolDetails {
	status?: string;
	error?: string;
	code?: string;
	id?: string;
	name?: string;
	surface?: string;
	sessionFile?: string;
	agents?: Array<Record<string, unknown>>;
	[k: string]: unknown;
}
function td(o: Record<string, unknown> = {}): ToolDetails {
	return o as ToolDetails;
}

// ── watch loop ──

async function sweepOrphans(): Promise<void> {
	// Как в оригинале: без ctx/каталога артефактов решений не принимаем.
	const ctx = getCtx();
	const dir = artifactDir();
	if (!ctx || !dir) return;
	await sweepOrphanPanes({ notify: (text, level) => ctx.ui.notify(text, level) }, ensureBackend(), dir, running);
}

async function watchTick(): Promise<void> {
	tickCount += 1;
	if (tickCount % 30 === 0) refreshConfig();
	// Раз в 20 тиков убираем сирот: пока есть живые дети, их панели могут умирать молча.
	if (tickCount % 20 === 0) await sweepOrphans().catch(() => {});
	const config = getConfig();
	if (!config) return;
	const live = [...running.values()].filter((r) => !r.finished);
	if (live.length === 0) {
		invalidateWidget();
		updateWidget();
		stopWatch(); // последний субагент завершился — до следующего spawn таймер не нужен
		return;
	}

	const now = Date.now();
	// Статус снимается батчем на каждый бэкенд: у родителя могут жить и панели,
	// и headless-дети (surface: auto + interactive, микс strict-политик).
	// Сбой бэкенда — перфор-бэкенд: tmux молчит, headless-дети наблюдаются дальше.
	const statuses = new Map<string, boolean>();
	const statusFailed = new Set<string>();
	for (const backendId of new Set(live.filter((r) => r.surface.target).map((r) => r.backendId ?? "tmux"))) {
		const surfaces = live.filter((r) => r.surface.target && (r.backendId ?? "tmux") === backendId).map((r) => r.surface);
		if (surfaces.length === 0) continue;
		try {
			const batch = await getBackend(backendId).batchStatus(surfaces);
			for (const [target, alive] of batch) statuses.set(`${backendId}:${target}`, alive);
		} catch {
			statusFailed.add(backendId);
		}
	}

	for (const r of live) {
		// target пуст до sendCommand (spawn ещё идёт): откат launchChild сам снимет запись.
		if (!r.surface.target) continue;
		const backend = getBackend(r.backendId ?? "tmux");
		const snap = readSnapshot(r.activityFile, r.id);
		if (snap) r.lastSnapshot = snap;

		// Incremental token usage/cost from the child session file (tail only).
		const usageDelta = readChildUsage(r.sessionFile, r.usage?.offset ?? 0);
		if (usageDelta.usage.total > 0 || usageDelta.usage.cost > 0) {
			const prev = r.usage ?? EMPTY_CHILD_USAGE;
			r.usage = {
				input: prev.input + usageDelta.usage.input,
				output: prev.output + usageDelta.usage.output,
				cacheRead: prev.cacheRead + usageDelta.usage.cacheRead,
				total: prev.total + usageDelta.usage.total,
				cost: prev.cost + usageDelta.usage.cost,
				offset: usageDelta.offset,
			};
		} else if (r.usage) {
			r.usage.offset = usageDelta.offset;
		}

		const sidecar = readExitSidecar(r.sessionFile);
		if (sidecar) {
			// Сначала обработка, потом снятие файла: при броске finished откатывается,
			// сайдкар цел — следующий тик повторит доставку.
			finishSubagent(r, sidecar, "sidecar")
				.then(() => unlinkExitSidecar(r.sessionFile))
				.catch(() => {
					r.finished = false;
				});
			continue;
		}

		if (!statusFailed.has(r.backendId ?? "tmux")) {
			let alive = statuses.get(`${r.backendId ?? "tmux"}:${r.surface.target}`) ?? false;
			if (!alive && r.backendId !== "headless") {
				// Негатив батча перепроверяем отдельным снимком: решение «ребёнок
				// разбился» стоит живой панели с оплаченной работой, а isAlive
				// глотает сбои, поэтому берём тот же batchStatus — он бросает при
				// недоступном tmux, и тогда считаем живым до следующего тика.
				// headless не нужен: pid-проверка не «глотает» сбои пачкой, false здесь точен.
				try {
					const recheck = await backend.batchStatus([r.surface]);
					alive = recheck.get(r.surface.target) ?? false;
				} catch {
					alive = true;
				}
			}
			if (!alive) {
				// Surface gone without a sidecar: crash path.
				finishSubagent(r, { type: "error", exitCode: 1, errorMessage: "Sub-agent surface disappeared before it reported completion." }, "crash")
					.catch(() => {
						r.finished = false;
					});
				continue;
			}
		}

		r.phase = classifyPhase(r, now, config.watchdog.snapshotStaleMs);

		// maxRuntimeMs: эскалация Escape → grace → kill → error-карточка.
		const timeoutAction = nextTimeoutAction(r, now, config.limits.maxRuntimeMs, TIMEOUT_KILL_GRACE_MS);
		if (timeoutAction === "escape") {
			r.timeoutEscalatedTs = now;
			getCtx()?.ui.notify(`subagents: ${r.name} exceeded maxRuntimeMs (${Math.round(config.limits.maxRuntimeMs / 1000)}s) — sending Escape, kill in ${TIMEOUT_KILL_GRACE_MS / 1000}s`, "warning");
			try {
				await backend.sendEscape(r.surface);
			} catch {}
		} else if (timeoutAction === "kill") {
			try {
				await backend.close(r.surface);
			} catch {}
			finishSubagent(r, { type: "error", exitCode: 124, errorMessage: `Killed: exceeded maxRuntimeMs (${Math.round(config.limits.maxRuntimeMs / 1000)}s) and ignored the timeout Escape.` }, "timeout")
				.catch(() => {
					r.finished = false;
				});
			continue;
		}

		if (r.phase === "stalled" && !r.interactive) {
			const stallAction = nextStallAction(r, now, config);
			if (process.env.PI_SUBAGENTS_DEBUG_LOG) {
				try {
					writeFileSync(process.env.PI_SUBAGENTS_DEBUG_LOG, `[parent] ${new Date().toISOString()} ${r.name} action=${stallAction} lastPing=${r.lastStallPingTs} repingTicks=${config.watchdog.stallRepingTicks} intervalMs=${config.watch.intervalMs}\n`, { flag: "a" });
				} catch {}
			}
			if (stallAction === "first") {
				r.stallPingSent = true;
				r.lastStallPingTs = now;
				getCtx()?.ui.notify(`subagents: ${r.name} looks stalled (no activity snapshot for ${Math.round(config.watchdog.snapshotStaleMs / 1000)}s)`, "warning");
			} else if (stallAction === "reping") {
				r.lastStallPingTs = now;
				const stallSec = Math.round((now - (r.lastSnapshot?.ts ?? now)) / 1000);
				getCtx()?.ui.notify(`subagents: ${r.name} still stalled (no snapshot for ${stallSec}s)`, "warning");
			}
		}
		if (r.phase !== "stalled" && r.stallPingSent) {
			// Recovered: quiet (widget only), allow a fresh ping if it stalls again.
			r.stallPingSent = false;
			r.lastStallPingTs = undefined;
		}

		// Stale-but-alive panes: check the terminal sentinel occasionally (crash fallback).
		// shouldCheckSentinel also covers children that died before writing any snapshot.
		if (shouldCheckSentinel(r, now, config) && tickCount % 5 === 0) {
			// The pane's visible area is taller than the sentinel's offset from the bottom
			// (prompt block + empty lines below it), so capture the whole visible area.
			// Headless: captureTail читает log-файл — сентинел в нём тот же.
			const tail = await backend.captureTail(r.surface, 100);
			const match = tail.match(EXIT_SENTINEL_RE);
			if (match) {
				const code = Number(match[1]);
				const summary = lastAssistantText(readLinesSafe(r.sessionFile));
				void finishSubagent(
					r,
					code === 0
						? { type: "done", exitCode: 0 }
						: { type: "error", exitCode: code, errorMessage: `Sub-agent process exited with code ${code}${summary ? "" : " and no final output"}.` },
					"sentinel",
				).catch(() => {
					r.finished = false;
				});
			}
		}
	}

	// Refresh elapsed clocks every ~5 ticks even if phases did not change.
	if (tickCount % 5 === 0) {
		invalidateWidget();
		updateWidget();
	} else {
		updateWidget();
	}
}

function refreshConfig(): void {
	const ctx = getCtx();
	if (!ctx) return;
	setConfig(loadConfig({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() }));
}

/** Lazy-init configRef как в оригинале (`configRef ?? (configRef = loadConfig(...))`). */
function ensureConfig(ctx: ExtensionContext): SubagentsConfig {
	const c = loadConfig({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
	setConfig(c);
	return c;
}

/** Таймер нужен, только пока живёт хотя бы один субагент: без него тик вхолостую
 * будит процесс раз в секунду на весь срок сессии. */
function startWatch(): void {
	if (watchTimer) return;
	watchTimer = setInterval(() => {
		void watchTick().catch(() => {});
	}, getConfig()?.watch.intervalMs ?? 1000);
	watchTimer.unref();
}

function stopWatch(): void {
	if (!watchTimer) return;
	clearInterval(watchTimer);
	watchTimer = undefined;
}

// startWatch/updateWidget живут здесь (watch-таймер — состояние entry), spawn.ts
// зовёт их через хуки: так spawn не импортирует index (цикл без сайд-эффектов).
setSpawnHooks({ startWatch, updateWidget });

// ── /subagents doctor ──

export async function collectDoctor(opts: { cwd?: string } = {}): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	const env = process.env;

	const tmuxV = await execFileAsync("tmux", ["-V"]);
	checks.push({ name: "tmux binary", ok: tmuxV.ok, detail: tmuxV.ok ? tmuxV.stdout : tmuxV.error });

	const inTmux = !!env.TMUX;
	const surface = getConfig()?.surface ?? "auto";
	checks.push({
		name: "pi inside tmux",
		ok: inTmux || surface !== "tmux",
		warn: !inTmux,
		detail: inTmux ? `pane ${env.TMUX_PANE ?? "?"}` : surface === "tmux" ? "not in tmux and surface: tmux is strict — spawn will fail (set surface: auto)" : "not in tmux — headless surfaces will be used (surface: auto)",
	});
	if (inTmux) {
		const list = await execFileAsync("tmux", ["list-panes", "-s", "-F", "#{pane_id}"]);
		checks.push({
			name: "tmux server",
			ok: list.ok,
			detail: list.ok ? `${list.stdout.split("\n").filter(Boolean).length} panes` : list.error,
		});
	}

	const piV = await execFileAsync("pi", ["--version"], 5000);
	checks.push({ name: "pi CLI", ok: piV.ok, detail: piV.ok ? piV.stdout : "not found in PATH" });

	const disabled = isDisabled(env);
	checks.push({
		name: "disabled flag",
		ok: !disabled,
		warn: disabled,
		detail: disabled ? "PI_SUBAGENTS_DISABLED=1 or --subagents-disabled" : "enabled",
	});

 	const ctx = getCtx();
	const cwd = opts.cwd ?? ctx?.cwd;
	const config = cwd ? getConfig() ?? loadConfig({ cwd, projectTrusted: ctx?.isProjectTrusted() ?? false }) : undefined;
	const sources = [globalConfigPath(), cwd ? projectConfigPath(cwd) : undefined].filter(
		(p): p is string => typeof p === "string" && existsSync(p),
	);
	checks.push({
		name: "config",
		ok: !!config,
		detail: config
			? `${sources.length ? sources.join(" + ") : "defaults"} · surface=${config.surface} · maxConcurrent=${config.limits.maxConcurrent} · maxRuntimeMs=${config.limits.maxRuntimeMs} · handoff=${config.tmux.handoff} · child.extensions=${config.child.extensions} · shellReadyMs=${config.tmux.shellReadyMs}`
			: "not loaded yet",
	});

	const defs = cwd ? discoverAgents(cwd) : [];
	const bySource = new Map<string, number>();
	for (const d of defs) bySource.set(d.source, (bySource.get(d.source) ?? 0) + 1);
	checks.push({
		name: "agent definitions",
		ok: defs.length > 0,
		warn: defs.length === 0,
		detail: [...bySource.entries()].map(([s, n]) => `${n} ${s}`).join(", ") || "none",
	});

	const sessionFile = ctx?.sessionManager.getSessionFile();
	checks.push({ name: "parent session file", ok: !!sessionFile, detail: sessionFile ?? "not available" });

	if (env.PI_SUBAGENTS_CHILD_ID) {
		checks.push({
			name: "child mode",
			ok: true,
			warn: true,
			detail: `this pi IS a sub-agent (id ${env.PI_SUBAGENTS_CHILD_ID})${env.PI_SUBAGENTS_SPAWNING === "1" ? ", spawning allowed" : ""}`,
		});
	}
	if (env[HANDOFF_GUARD_ENV]) {
		checks.push({ name: "handoff guard", ok: true, detail: "PI_SUBAGENTS_TMUX_HANDOFF=1 (started by a handoff)" });
	}

	return checks;
}

// ── extension entrypoint ──

export default function subagentsExtension(pi: ExtensionAPI): void {
	setPi(pi);

	// Child sessions never get parent tools (recursion guard) — unless their
	// agent definition opted into recursive spawning (PI_SUBAGENTS_SPAWNING=1,
	// set by the launch script for `spawning: true` agents).
	if (process.env.PI_SUBAGENTS_CHILD_ID && process.env.PI_SUBAGENTS_SPAWNING !== "1") return;

	pi.registerFlag("subagents-disabled", { description: "Disable the subagents extension for this run.", type: "boolean", default: false });

	pi.on("session_start", (_event, ctx) => {
		setCtx(ctx);
		refreshConfig();
		// Панели переживают reload (см. closesSurfacesOnShutdown), а running —
		// reload модуля через globalThis-стейдж: возвращаем их под наблюдение.
		if ([...running.values()].some((r) => !r.finished)) {
			invalidateWidget(); // виджет снесён разрывом сессии — перерисовать принудительно
			startWatch();
			updateWidget();
		}
		void maybeHandoff(ctx); // watch стартует при первом spawn (см. startWatch)
		// Следы прошлых прогонов убираем сразу при старте сессии: дети могут так и не появиться,
		// а таймер watchа без детей не крутится (см. watchTick / stopWatch).
		void sweepOrphans().catch(() => {});
	});

	pi.on("session_shutdown", (event) => {
		stopWatch();
		// Панели закрываем только при выходе из pi: /reload (включили другое
		// расширение) ронял работающие прогоны, а работа субагента уже оплачена.
		if (closesSurfacesOnShutdown(event.reason)) {
			for (const r of [...running.values()]) {
				if (r.finished) continue;
				// обработчик не async (пи ждёт его синхронно) — проверка «панели нет» в then-цепочке
				const b = getBackend(r.backendId ?? "tmux");
				b.close(r.surface)
					.then(() => b.isAlive(r.surface))
					.then((alive) => { if (!alive) dropPaneRecord(r); })
					.catch(() => {});
			}
			running.clear();
			return;
		}
		// reload и форк продолжают ту же беседу — агентов опекаем дальше (см.
		// session_start). Новая/открытая сессия — другая беседа: панели не трогаем,
		// но результат вернуть некуда, поэтому снимаем учёт.
		if (event.reason === "new" || event.reason === "resume") running.clear();
	});

	// Дети стартуют с --no-extensions (см. buildLaunchScript): sandbox/bash-guard
	// в них не загружены, и их bash пошёл бы мимо песочницы родителя. Пока
	// предикат sandbox-state говорит «изолируем» (уровень dev/untrusted, бэкенд
	// жив, не yolo), спавн и resume блокируем — иначе уровень обходится одной
	// делегацией ребёнку. Пользовательские /spawn /iterate /plan не трогаем:
	// человек сам решает, поднимать ли ребёнка в той же песочнице вручную.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "spawn_agent" && event.toolName !== "resume_agent") return;
		if (!sandboxIsolates(ctx)) return;
		return {
			block: true,
			reason:
				"Дочерние pi стартуют без расширений (--no-extensions) и прошли бы мимо песочницы. " +
				"Подними ребёнка вручную в той же песочнице или отключи уровень /sandbox off.",
		};
	});

	pi.registerTool({
		name: "spawn_agent",
		label: "spawn_agent",
		description:
			"Spawn a sub-agent in its own tmux pane or headless process (surface policy decides; inside tmux you get a pane). This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. When the sub-agent finishes, its result is AUTOMATICALLY delivered as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT fabricate, assume, or summarize results after calling this tool. After spawning, either end your turn immediately or work on other independent tasks (including spawning more sub-agents in parallel).",
		promptSnippet:
			"Use spawn_agent for parallelizable sub-tasks (scouting, implementation, review). Spawn multiple at once for parallel work; results arrive automatically as steer messages.",
		promptGuidelines: [
			"Spawn calls are async: never poll, wait, or sleep for a sub-agent result — the harness steers it back automatically.",
			"Do not fabricate or assume sub-agent results; act only on the delivered steer message.",
			"Use agent definitions (agents_list) for model/tools defaults; use fork only when the sub-agent truly needs your conversation context.",
		],
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Display name for the sub-agent (shown in the widget and tmux window)." })),
			task: Type.String({ description: "Task prompt for the sub-agent." }),
			agent: Type.Optional(Type.String({ description: "Agent definition name (loads model/tools/skills defaults from .pi/agents)." })),
			fork: Type.Optional(Type.Boolean({ description: "Force full-context fork mode for this spawn (child starts with your conversation)." })),
			interactive: Type.Optional(
				Type.Boolean({ description: "Mark as interactive: no stall notifications; the user drives the pane." }),
			),
			model: Type.Optional(Type.String({ description: "Model override (provider/id)." })),
			thinking: Type.Optional(Type.String({ description: "Thinking level override (e.g. minimal, medium, high)." })),
			systemPrompt: Type.Optional(Type.String({ description: "Append to the sub-agent system prompt (or set on an agent definition instead)." })),
			skills: Type.Optional(Type.String({ description: "Comma-separated skill names to load in the sub-agent." })),
			tools: Type.Optional(Type.String({ description: "Comma-separated native tool allowlist for the sub-agent." })),
						cwd: Type.Optional(Type.String({ description: "Working directory for the sub-agent (absolute or relative to the project)." })),
			worktree: Type.Optional(Type.Boolean({ description: "Run the child in its own git worktree on a fresh branch (subagent/<name>-<id>) instead of the shared working tree. Result card reports the worktree path and branch; review and merge it yourself." })),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (isDisabledFlag(pi)) {
				return { content: [{ type: "text", text: "Subagents are disabled." }], details: td({ error: "disabled" }) };
			}
			const outcome = await spawnAgentInternal(params as SpawnParams, pi);
			if (!outcome.ok) {
				return {
					content: [{ type: "text", text: `spawn_agent failed: ${outcome.error}` }],
					details: td({ error: outcome.error, code: outcome.code }),
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `Sub-agent "${outcome.name}" started (id ${outcome.id}, ${outcome.worktree ? `worktree ${outcome.worktree.path} on ${outcome.worktree.branch}, ` : ""}surface ${outcome.surface}). When it finishes, its result is delivered automatically as a steer message — do not poll.`,
					},
				],
				details: td({ status: "started", id: outcome.id, name: outcome.name, sessionFile: outcome.sessionFile, surface: outcome.surface, ...(outcome.worktree ? { worktree: outcome.worktree } : {}) }),
			};
		},

		renderCall(args, theme) {
			const a = args as Partial<SpawnParams>;
			let text = theme.fg("toolTitle", theme.bold("spawn_agent ")) + theme.fg("muted", a.name ?? a.agent ?? "subagent");
			if (a.agent) text += theme.fg("dim", ` (${a.agent})`);
			if (a.fork) text += theme.fg("dim", " [fork]");
			if (a.task) text += `\n${theme.fg("dim", `  ${truncateToWidth(a.task.slice(0, 120), 100)}`)}`;
			return new Text(text, 0, 0);
		},
	});

	pi.registerTool({
		name: "agents_list",
		label: "agents_list",
		description:
			"List available sub-agent definitions (project .pi/agents/*.md, global ~/.pi/agent/agents/*.md, and bundled planner/scout/worker/reviewer) with their defaults. Read-only discovery tool — call it before spawn_agent when you are unsure which agent fits.",
		parameters: Type.Object({}),
		async execute() {
			const ctx = getCtx();
			const defs = ctx ? discoverAgents(ctx.cwd) : [];
			if (defs.length === 0) {
				return {
					content: [{ type: "text", text: "No agent definitions found. Spawn without `agent` to use defaults, or create .pi/agents/<name>.md." }],
					details: td({ agents: [] }),
				};
			}
			const lines = defs.map((d) => {
				const bits = [d.name, d.source];
				if (d.model) bits.push(`model: ${d.model}`);
				if (d.thinking) bits.push(`thinking: ${d.thinking}`);
				if (d.sessionMode !== "standalone") bits.push(`session-mode: ${d.sessionMode}`);
				if (d.autoExit) bits.push("auto-exit");
				if (d.spawning) bits.push("spawning");
				const desc = d.description ? ` — ${d.description}` : "";
				return `- ${bits.join(" · ")}${desc}`;
			});
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: td({
					agents: defs.map((d) => ({ name: d.name, source: d.source, model: d.model, sessionMode: d.sessionMode, autoExit: d.autoExit, file: d.file })),
				}),
			};
		},
	});

	pi.registerTool({
		name: "interrupt_agent",
		label: "interrupt_agent",
		description:
			"Send Escape (pane) / SIGINT (headless) to the active turn of a running sub-agent, cancelling the in-progress model turn. The sub-agent session stays alive (surface, session file, watch loop) and returns to waiting; use resume_agent to continue it.",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Exact running sub-agent id (from the spawn_agent result)." })),
			name: Type.Optional(Type.String({ description: "Exact running sub-agent display name." })),
		}),
		async execute(_toolCallId, params) {
			const { id, name } = params as { id?: string; name?: string };
			if (!id && !name) {
				return { content: [{ type: "text", text: "Provide id or name." }], details: td({ error: "missing-target" }) };
			}
			const match = [...running.values()].find((r) => !r.finished && (id ? r.id === id : r.name.toLowerCase() === (name ?? "").toLowerCase()));
			if (!match) {
				const names = [...running.values()].filter((r) => !r.finished).map((r) => `${r.name} (${r.id})`).join(", ") || "(none)";
				return { content: [{ type: "text", text: `No running sub-agent matched. Running: ${names}` }], details: td({ error: "not-found" }) };
			}
			try {
				await getBackend(match.backendId ?? "tmux").sendEscape(match.surface);
			} catch (err) {
				return { content: [{ type: "text", text: `Interrupt failed: ${(err as Error).message}` }], details: td({ error: (err as Error).message }) };
			}
			match.stallPingSent = false;
			getCtx()?.ui.notify(`subagents: ${match.name} interrupted (turn cancelled)`, "info");
			// sessionFile в ответе: без него resume прерванного ребёнка невозможен
			// (карточки-результата ещё не было, а путь нужен именно сейчас)
			return { content: [{ type: "text", text: `Interrupted "${match.name}" — its session is still alive and waiting. Resume with resume_agent (sessionPath: ${match.sessionFile}).` }], details: td({ status: "interrupted", id: match.id, sessionFile: match.sessionFile }) };
		},
	});

	pi.registerTool({
		name: "resume_agent",
		label: "resume_agent",
		description:
			"Resume a previous sub-agent session in a new surface (async). Use when a sub-agent pinged you for help (answer with `message`), or to continue a finished/aborted session from its session file.",
		parameters: Type.Object({
			sessionPath: Type.String({ description: "Path to the sub-agent session .jsonl file (given in the sub-agent result)." }),
			name: Type.Optional(Type.String({ description: "Display name for the resumed pane." })),
			message: Type.Optional(Type.String({ description: "Follow-up instruction sent to the resumed agent (e.g. your answer to its ping)." })),
			autoExit: Type.Optional(
				Type.Boolean({ description: "Auto-exit after the next response (default true for autonomous follow-up; false for interactive handoff)." }),
			),
		}),
		async execute(_toolCallId, params) {
			const { sessionPath, name, message, autoExit } = params as { sessionPath: string; name?: string; message?: string; autoExit?: boolean };
			// Общий путь со spawn: disabled-флаг, tmux-probe, лимит, surface, след,
			// откат — всё в spawnAgentInternal (раньше здесь был дубликат-клон).
			const outcome = await spawnAgentInternal(
				{ task: message ?? "(resumed session)", name, resume: { sessionPath, message, autoExit } },
				pi,
			);
			if (!outcome.ok) {
				return { content: [{ type: "text", text: outcome.error }], details: td({ error: outcome.code ?? "error" }) };
			}
			return {
				content: [{ type: "text", text: `Resumed sub-agent "${outcome.name}" (id ${outcome.id}, surface ${outcome.surface}). Result arrives automatically as a steer message.` }],
				details: td({ status: "resumed", id: outcome.id, sessionFile: outcome.sessionFile }),
			};
		},
	});

	pi.registerCommand("spawn", {
		description: "Spawn a sub-agent: /spawn [agent] <task...>",
		async handler(args, ctx) {
			const trimmed = (args ?? "").trim();
			let agent: string | undefined;
			let task: string | undefined;
			if (trimmed) {
				const firstSpace = trimmed.search(/\s/);
				if (firstSpace > 0 && trimmed.slice(firstSpace + 1).trim().length > 0 && trimmed.slice(0, firstSpace).trim()) {
					const first = trimmed.slice(0, firstSpace).trim();
					const rest = trimmed.slice(firstSpace + 1).trim();
					const known = ctx ? discoverAgents(ctx.cwd).some((d) => d.name === first) : false;
					if (known || rest.length === 0) {
						agent = first;
						task = rest;
					} else {
						task = trimmed;
					}
				} else {
					task = trimmed;
				}
			}
			if (!task) {
				const defs = discoverAgents(ctx.cwd);
				if (defs.length > 0) {
					const picked = await ctx.ui.select("Which agent?", defs.map((d) => `${d.name}${d.description ? ` — ${d.description}` : ""}`));
					agent = picked ? picked.split(" — ")[0].trim() : undefined;
				}
				task = await ctx.ui.input("Task for the sub-agent", "e.g. Map the auth module and list entry points");
			}
			if (!task) {
				ctx.ui.notify("subagents: /spawn cancelled", "info");
				return;
			}
			const outcome = await spawnAgentInternal({ task, agent, name: agent ? `Spawn: ${agent}` : undefined }, pi);
			if (outcome.ok) {
				ctx.ui.notify(`subagents: spawned "${outcome.name}" (surface ${outcome.surface})`, "info");
			} else {
				ctx.ui.notify(`subagents: ${outcome.error}`, "error");
			}
		},
	});

	pi.registerTool({
		name: "kill_agent",
		label: "kill_agent",
		description:
			"Hard-kill a running sub-agent (SIGTERM to its pane/process), cancelling it without waiting for the turn to end. Unlike interrupt_agent the session is closed and an error result is delivered. Its git worktree (worktree: true spawns) is left on disk — remove it yourself if the work is worthless.",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Exact running sub-agent id (from the spawn_agent result)." })),
			name: Type.Optional(Type.String({ description: "Exact running sub-agent display name." })),
		}),
		async execute(_toolCallId, params) {
			const { id, name } = params as { id?: string; name?: string };
			if (!id && !name) {
				return { content: [{ type: "text", text: "Provide id or name." }], details: td({ error: "missing-target" }) };
			}
			const match = [...running.values()].find((r) => !r.finished && (id ? r.id === id : r.name.toLowerCase() === (name ?? "").toLowerCase()));
			if (!match) {
				const names = [...running.values()].filter((r) => !r.finished).map((r) => `${r.name} (${r.id})`).join(", ") || "(none)";
				return { content: [{ type: "text", text: `No running sub-agent matched. Running: ${names}` }], details: td({ error: "not-found" }) };
			}
			try {
				await getBackend(match.backendId ?? "tmux").close(match.surface);
			} catch {}
			await finishSubagent(match, { type: "error", exitCode: 137, errorMessage: `Killed via kill_agent${match.worktree ? ` (worktree ${match.worktree.path} on ${match.worktree.branch} kept)` : ""}.` }, "killed");
			return { content: [{ type: "text", text: `Killed "${match.name}" (surface ${match.surface.target}).` }], details: td({ status: "killed", id: match.id }) };
		},
	});

	pi.registerCommand("subagents", {
		description: "Subagents utilities: /subagents doctor | /subagents list",
		async handler(args, ctx) {
			const cmd = (args ?? "").trim().split(/\s+/)[0];
			if (!cmd || cmd === "help") {
				ctx.ui.notify("subagents: usage: /subagents doctor | /subagents list", "info");
				return;
			}
			if (cmd === "list") {
				getPi()?.sendMessage({
					customType: REPORT_CUSTOM_TYPE,
					content: renderStatusReport([...running.values()], recent),
					display: true,
				});
				return;
			}
			if (cmd !== "doctor") {
				ctx.ui.notify(`subagents: unknown sub-command "${cmd}" (available: doctor, list)`, "error");
				return;
			}
			const checks = await collectDoctor();
			const failed = checks.filter((c) => !c.ok).length;
			getPi()?.sendMessage({
				customType: REPORT_CUSTOM_TYPE,
				content: `subagents doctor\n${renderDoctorReport(checks)}`,
				display: true,
			});
			ctx.ui.notify(failed === 0 ? "subagents: doctor — all checks passed" : `subagents: doctor — ${failed} problem(s)`, failed === 0 ? "info" : "warning");
		},
	});

	pi.registerCommand("iterate", {
		description: "Spawn a sub-agent with a FORK of the current session (full conversation context): /iterate [agent] <task...>",
		async handler(args, ctx) {
			const trimmed = (args ?? "").trim();
			if (!trimmed) {
				ctx.ui.notify("subagents: usage: /iterate [agent] <task...>", "info");
				return;
			}
			let agent: string | undefined;
			let task = trimmed;
			const firstSpace = trimmed.search(/\s/);
			if (firstSpace > 0) {
				const first = trimmed.slice(0, firstSpace).trim();
				const rest = trimmed.slice(firstSpace + 1).trim();
				if (first && rest && discoverAgents(ctx.cwd).some((d) => d.name === first)) {
					agent = first;
					task = rest;
				}
			}
			const outcome = await spawnAgentInternal({ task, agent, fork: true, name: "iterate", systemPrompt: ITERATE_PROMPT }, pi);
			if (outcome.ok) {
				ctx.ui.notify(`subagents: iterate spawned "${outcome.name}" (surface ${outcome.surface}) — it sees the full conversation`, "info");
			} else {
				ctx.ui.notify(`subagents: ${outcome.error}`, "error");
			}
		},
	});

	pi.registerCommand("plan", {
		description: "Phased sub-agent workflow (planner → worker → reviewer → test): /plan <task...>",
		async handler(args, ctx) {
			const task = (args ?? "").trim();
			if (!task) {
				ctx.ui.notify("subagents: usage: /plan <task...>", "info");
				return;
			}
			const knownRole = (role: "planner" | "worker" | "reviewer") => {
				const has = !!resolveAgent(ctx.cwd, role);
				return { agent: has ? role : undefined, hasDef: has };
			};
			const p1 = knownRole("planner");
			const p2 = knownRole("worker");
			const p3 = knownRole("reviewer");
			const p4 = p2;
			const outcome = await spawnAgentInternal(
				{
					task: `Plan (do NOT implement): ${task}`,
					name: "plan: planner",
					agent: p1.agent,
					systemPrompt: p1.hasDef ? undefined : PHASE_FALLBACK_PROMPTS.planner,
				},
				pi,
			);
			if (!outcome.ok) {
				ctx.ui.notify(`subagents: /plan failed at phase 1 (planner): ${outcome.error}`, "error");
				return;
			}
			const instruction = [
				"Subagents /plan — phased workflow started. Results of each phase arrive automatically as steer messages; do not poll.",
				`Task: ${task}`,
				`Phase 1/4 (planner) is running (surface ${outcome.surface}).`,
				`When the planner result arrives, start phase 2/4 with spawn_agent:`,
				`  name: "plan: worker"${p2.agent ? `\n  agent: "${p2.agent}"` : ""}`,
				`  task: "Implement the plan below for the task: «${task}».\n\nPlan:\n<paste the planner's full summary verbatim here>"`,
				`When the worker result arrives, start phase 3/4 with spawn_agent:`,
				`  name: "plan: reviewer"${p3.agent ? `\n  agent: "${p3.agent}"` : ""}`,
				`  task: "Review the changes made for the task: «${task}». Run the relevant tests if available; report the verdict and remaining risks."`,
				`When the reviewer result arrives, start phase 4/4 (test) with spawn_agent:`,
				`  name: "plan: test"${p4.agent ? `\n  agent: "${p4.agent}"` : ""}`,
				`  task: "Run the project's test suite and build (for the changes made for the task: «${task}»). If there are failures caused by these changes — fix them and re-run. If the project has no tests — say so and run a quick smoke check. Report results."`,
				"When the test phase result arrives, give the user a final summary: what was planned, what was done, the review verdict, test results, and remaining risks.",
			].join("\n");
			pi.sendMessage(
				{
					customType: REPORT_CUSTOM_TYPE,
					content: instruction,
					display: true,
					details: { plan: true, task },
				},
				{ triggerTurn: true, deliverAs: "steer" },
			);
			ctx.ui.notify(`subagents: /plan started — planner running (surface ${outcome.surface})`, "info");
		},
	});

	pi.registerMessageRenderer(RESULT_CUSTOM_TYPE, (message, { expanded }, theme) => {
		const d = message.details as SubagentResultDetails | undefined;
		if (!d) return new Text(typeof message.content === "string" ? message.content : "", 0, 0);

		const marker = d.status === "done" ? theme.fg("success", "✓") : d.status === "ping" ? theme.fg("warning", "⇠") : theme.fg("error", "✗");
		const title =
			marker +
			" " +
			theme.bold(d.name) +
			" " +
			theme.fg(d.status === "done" ? "success" : "warning", d.status) +
			theme.fg("muted", ` · ${formatElapsedMs(d.elapsedMs)} · exit ${d.exitCode}`);

		if (!expanded) {
			const firstLine = (d.status === "ping" ? d.ping?.message : d.summary ?? (d.noSummary ? "(no final answer — resume_agent to ask for a report)" : d.errorMessage))?.split("\n")[0]?.slice(0, 140);
			return new Text(`${title}${firstLine ? `\n${theme.fg("text", firstLine)}` : ""}\n${theme.fg("dim", "Ctrl+O to expand")}`, 0, 0);
		}

		const lines: string[] = [title, ""];
		if (d.status === "ping") {
			lines.push(theme.fg("warning", `Needs help: ${d.ping?.message ?? ""}`));
		} else if (d.status === "done" && d.noSummary) {
			lines.push(theme.fg("warning", "No final answer: the sub-agent finished without writing a text report."));
			lines.push(theme.fg("dim", "Use resume_agent (sessionPath + message) to ask it for a final report."));
		} else {
			lines.push(...(d.summary ?? d.errorMessage ?? "(no output)").split("\n").map((l) => theme.fg("text", l)));
		}
		lines.push("");
		if (d.tokens) {
			const cost = typeof d.costUsd === "number" && d.costUsd > 0 ? ` · $${d.costUsd < 0.01 ? d.costUsd.toFixed(4) : d.costUsd.toFixed(2)}` : "";
			lines.push(theme.fg("dim", `Tokens:   ↑${formatTokens(d.tokens.input)} ↓${formatTokens(d.tokens.output)} (total ${formatTokens(d.tokens.total)})${cost}`));
		}
		if (d.worktree) {
			lines.push(theme.fg("dim", `Worktree: ${d.worktree.path} (branch ${d.worktree.branch}; git -C ${d.worktree.path} diff)`));
		}
		lines.push(theme.fg("dim", `Session:  ${d.sessionFile}`));
		lines.push(theme.fg("dim", `Resume:   pi --resume ${d.sessionFile}`));
		return new Text(lines.join("\n"), 0, 0);
	});

	pi.registerMessageRenderer(REPORT_CUSTOM_TYPE, (message, _env, theme) => {
		const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
		return new Text(theme.fg("dim", text), 0, 0);
	});
}

// ── совместимость внешнего API модуля ──
// Тесты (test/subagents*.test.mjs, *-live.mjs) и сторонние модули импортируют
// эти имена с путя расширения; после разбиения они живут в подмодулях.
export {
	buildLaunchScript,
	isDisabledFlag,
	resumePlan,
	selectBackend,
	planWorktree,
	createWorktree,
	spawnAgentInternal,
	waitForShellReady,
	type SpawnOutcome,
	type SpawnParams,
} from "./spawn.ts";
export { classifyPhase, nextStallAction, nextTimeoutAction, shouldCheckSentinel, TIMEOUT_KILL_GRACE_MS } from "./watch.ts";
export {
	dropPaneRecord,
	isShellCmd,
	ORPHAN_GRACE_MS,
	orphanCandidate,
	paneRecordFile,
	SHELL_COMMANDS,
	sweepForeignTrails,
	sweepPaneRecords,
	SWEEP_MAX_CLOSES,
	trailPointsToForeignPane,
	writePaneRecord,
} from "./orphans.ts";
export {
	findStaleResumedEntry,
	readExitSidecar,
	resultText,
	pickSummary,
	pushRecent,
	recent,
	RECENT_CAP,
	unlinkExitSidecar,
} from "./completion.ts";
export { renderDoctorReport, renderStatusReport, widgetLines, type DoctorCheck } from "./render.ts";
export { closesSurfacesOnShutdown, runTmuxHandoff } from "./handoff.ts";
export { EXIT_SENTINEL_RE } from "./prompts.ts";
