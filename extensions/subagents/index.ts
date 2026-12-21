/**
 * Subagents — asynchronous sub-agent management for pi (tmux-based).
 *
 * Parent side (this file):
 * - tools: spawn_agent, agents_list, interrupt_agent, resume_agent
 * - command: /spawn [agent] <task...>
 * - live widget with per-agent status (starting/active/waiting/stalled)
 * - watchdog driven by child-written activity snapshots
 * - completion via `.exit` sidecar (fast path) / surface loss (crash path)
 * - results steered back as a styled custom message
 * - tmux handoff at startup when pi runs outside tmux (config: ask/auto/never)
 *
 * Child side lives in child.ts (loaded with `pi -e`); the parent registers
 * nothing in child sessions (PI_SUBAGENTS_CHILD_ID guard) — recursive spawns
 * are impossible by construction.
 */
import { execFile, execFileSync, spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	AgentDefinition,
	ActivitySnapshot,
	ExitSidecar,
	MuxBackend,
	PaneInfo,
	ResultStatus,
	RunningSubagent,
	SessionMode,
	SubagentResultDetails,
	SurfaceRef,
} from "./types.ts";
import { globalConfigPath, isDisabled, loadConfig, persistHandoffPreference, projectConfigPath, SubagentsConfig } from "./config.ts";
import { createTmuxBackend } from "./tmux-backend.ts";
import {
	PARENT_TOOLS,
	buildChildToolAllowlist,
	discoverAgents,
	resolveAgent,
	resolveChildCwd,
	resolveSessionMode,
} from "./agents.ts";
import { EMPTY_CHILD_USAGE, createChildSession, lastAssistantText, readChildUsage, sessionsRootFor } from "./session.ts";
import { readJson as readJsonSafe } from "../json-store.ts";
import { isYolo } from "../yolo-mode.ts";
import { sandboxIsolates } from "../sandbox-state.ts";

const CHILD_SCRIPT = fileURLToPath(new URL("./child.ts", import.meta.url));
const PARENT_SCRIPT = fileURLToPath(new URL("./index.ts", import.meta.url));
const WIDGET_KEY = "subagents";
const RESULT_CUSTOM_TYPE = "subagents.result";
const REPORT_CUSTOM_TYPE = "subagents.report";
const HANDOFF_GUARD_ENV = "PI_SUBAGENTS_TMUX_HANDOFF";
export const EXIT_SENTINEL_RE = /__SUBAGENT_EXIT_(\d+)/;

/**
 * Completion protocol appended to non-auto-exit (interactive) children: they
 * close only via agent_done/agent_ping, and nothing else tells the model to
 * call it — without this prompt the parent waits forever after a finished
 * turn (idle snapshot is "waiting", not "stalled").
 */
const COMPLETION_PROTOCOL_PROMPT =
	"COMPLETION PROTOCOL: You are a sub-agent in an interactive session. When the task is fully complete, you MUST call the agent_done tool (no arguments): your last assistant message is delivered to the parent agent and the session closes. " +
	"If you are blocked on a decision or missing information, call the agent_ping tool with a message describing what you need. " +
	"Do not end a turn expecting the task to be picked up later — call one of these tools when done or blocked.";

/**
 * Same for auto-exit children: they close on their own after the final turn, and
 * the parent gets the last assistant message. Without this the model often ends
 * the turn with a tool call only (agent_done counts) — the parent then receives
 * an empty summary and has to resume the session to ask for a report.
 */
const FINAL_REPORT_PROMPT =
	"FINAL REPORT: you run as a sub-agent — your last assistant message is the result delivered to the parent agent. " +
	"Write a short text report (what was done, what was verified, what is left) in the same turn you finish, before any final tool call. " +
	"A final turn that is only a tool call delivers nothing.";

/** Default system prompt for /iterate without an explicit agent definition. */
const ITERATE_PROMPT =
	"You are an iteration sub-agent running in a FORKED copy of the parent session: the full parent conversation is your context. " +
	"Apply the task below on top of that context. Keep changes focused on the task, verify with tests when possible, " +
	"and finish with a short report: what changed, what was verified, what was left undone (if anything).";

const PHASE_FALLBACK_PROMPTS: Record<"planner" | "worker" | "reviewer", string> = {
	planner:
		"You are a planning sub-agent. Do not implement: explore the codebase read-only and finish with a concise plan (goal, ordered steps with file paths, risks, verification commands).",
	worker:
		"You are an implementation sub-agent. Execute the given plan precisely with minimal changes, run the relevant tests, do not commit; finish with a report of changes and verification.",
	reviewer:
		"You are a code review sub-agent. Review the recent changes (git diff) for correctness, edge cases and test coverage; run available checks; finish with a verdict, issues by severity and notes. Do not fix anything yourself.",
};

// ── module state (single pi process = one parent session at a time) ──

let latestCtx: ExtensionContext | undefined;
let configRef: SubagentsConfig | undefined;
let backend: MuxBackend | undefined;
/**
 * Работа субагентов должна переживать /reload (включили другое расширение,
 * поправили этот же код): jiti вычисляет модуль заново, поэтому карта живёт на
 * globalThis и новый экземпляр расширения продолжает опекать те же панели.
 * Без этого reload ронял панели (см. closesSurfacesOnShutdown) и терял агентов.
 */
const RUNNING_KEY = Symbol.for("pi.subagents.running");
const running: Map<string, RunningSubagent> =
	((globalThis as unknown as Record<symbol, unknown>)[RUNNING_KEY] ??= new Map<string, RunningSubagent>());
let watchTimer: NodeJS.Timeout | undefined;
let tickCount = 0;
let lastWidgetJson = "";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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

// ── small helpers ──

function newId(): string {
	return Math.random().toString(16).slice(2, 10);
}

function quote(arg: string): string {
	return `'${arg.replace(/'/g, "'\\''")}'`;
}

function slugify(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, "")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	return slug || "subagent";
}

function formatElapsedMs(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(totalSec / 3600);
	const m = Math.floor((totalSec % 3600) / 60);
	const s = totalSec % 60;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${s}s`;
	return `${s}s`;
}

function formatClock(startTime: number): string {
	const totalSec = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
	const m = Math.floor(totalSec / 60);
	const s = totalSec % 60;
	return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

function formatUsage(r: RunningSubagent): string | undefined {
	const u = r.usage;
	if (!u || (u.total === 0 && u.cost === 0)) return undefined;
	const cost = u.cost > 0 ? ` $${u.cost < 0.01 ? u.cost.toFixed(4) : u.cost.toFixed(2)}` : "";
	return ` · ${formatTokens(u.total)} tok${cost}`;
}

function execFileAsync(cmd: string, args: string[], timeoutMs = 3000): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
	return new Promise((res) => {
		execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
			if (err) res({ ok: false, error: (err as Error).message.split("\n")[0] });
			else res({ ok: true, stdout: (stdout as string).trim() });
		});
	});
}

/** Last non-empty line of a shell pane ending with a prompt marker. */
const PROMPT_TAIL_RE = /[$>❯#%]\s*$/;

/**
 * Smart shell-ready: poll capture-pane until the pane's last non-empty line
 * looks like a prompt (last char is one of $ > ❯ # %). Replaces a blind
 * fixed delay; `timeoutMs` is the MAX wait — on timeout the caller proceeds
 * anyway (launch is best-effort, the sentinel/crash path covers the rest).
 * Returns true when a prompt marker was seen.
 */
export async function waitForShellReady(
	backend: MuxBackend,
	surface: SurfaceRef,
	timeoutMs: number,
	pollMs = 125,
): Promise<boolean> {
	if (timeoutMs <= 0) return false;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			const tail = await backend.captureTail(surface, 6);
			const lines = tail.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l.length > 0);
			const last = lines[lines.length - 1] ?? "";
			if (last && PROMPT_TAIL_RE.test(last)) return true;
		} catch {
			// Pane not capturable yet: keep waiting.
		}
		if (Date.now() >= deadline) return false;
		await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
	}
}

function readSnapshot(file: string, childId: string): ActivitySnapshot | undefined {
	const data = readJsonSafe<Partial<ActivitySnapshot>>(file);
	if (!data || data.v !== 1 || data.childId !== childId || typeof data.ts !== "number") return undefined;
	return data as ActivitySnapshot;
}

export function readExitSidecar(sessionFile: string): ExitSidecar | undefined {
	const data = readJsonSafe<Partial<ExitSidecar>>(`${sessionFile}.exit`);
	if (!data || (data.type !== "done" && data.type !== "ping" && data.type !== "error")) return undefined;
	return data as ExitSidecar;
}

/** Сайдкар снимается только после УСПЕШНОЙ обработки: бросок в finishSubagent
 *  иначе терял результат навсегда (файл удалён, повторного чтения нет). */
export function unlinkExitSidecar(sessionFile: string): void {
	try {
		unlinkSync(`${sessionFile}.exit`);
	} catch {}
}

function artifactDir(): string | undefined {
	const sm = latestCtx?.sessionManager;
	if (!sm) return undefined;
	const dir = sm.getSessionDir();
	const id = sm.getSessionId();
	if (!dir || !id) return undefined;
	return join(dir, "artifacts", id);
}

function ensureBackend(): MuxBackend {
	backend ??= createTmuxBackend();
	return backend;
}

// ── widget ──

function activityLabel(r: RunningSubagent): string {
	if (r.phase === "active") {
		const tool = r.lastSnapshot?.toolActive ? r.lastSnapshot.toolName : undefined;
		return tool ? `active · ${tool}` : "active";
	}
	return r.phase === "starting" ? "starting…" : r.phase;
}

export function widgetLines(list: RunningSubagent[]): string[] | undefined {
	const rows = list.filter((r) => !r.finished);
	if (rows.length === 0) return undefined;
	rows.sort((a, b) => a.startTime - b.startTime);
	const width = 64;
	const title = ` Subagents — ${rows.length} running `;
	// Top border must be exactly `width` chars: "╭─" (2) + title + dashes + "╮" (1).
	const top = `╭─${title}${"─".repeat(Math.max(1, width - title.length - 3))}╮`;
	const lines = [top];
	for (const r of rows) {
		const label = `${r.name}${r.agent ? ` (${r.agent})` : ""}`;
		const state = activityLabel(r);
		const usage = formatUsage(r) ?? "";
		const clock = formatClock(r.startTime);
		const row = ` ${clock}  ${truncateToWidth(label, Math.max(8, width - 14 - state.length - usage.length - 2))}  ${state}${usage}`;
		lines.push(truncateToWidth(row.padEnd(width), width));
	}
	lines.push(`╰${"─".repeat(width - 2)}╯`);
	return lines;
}

function updateWidget(): void {
	const ui = latestCtx?.ui;
	if (!ui || !configRef?.widget.enabled) return;
	const lines = widgetLines([...running.values()]);
	const key = JSON.stringify(lines);
	if (key === lastWidgetJson) return;
	lastWidgetJson = key;
	ui.setWidget(WIDGET_KEY, lines);
}

// ── completion handling ──

export function resultText(status: ResultStatus, name: string, summary?: string, ping?: { message: string }, errorMessage?: string, sessionFile?: string): string {
	if (status === "ping") {
		return `Sub-agent "${name}" needs help: ${ping?.message ?? ""}\nSession: ${sessionFile ?? "(unknown)"} — respond with resume_agent (sessionPath + message).`;
	}
	if (status === "error") {
		return `Sub-agent "${name}" FAILED: ${errorMessage ?? "unknown error"}. Session: ${sessionFile ?? "(unknown)"}`;
	}
	if (!summary) {
		return `Sub-agent "${name}" finished, but did not write a final answer (empty summary). If an answer is needed — resume_agent (sessionPath + message asking for a final report).\nSession: ${sessionFile ?? "(unknown)"}`;
	}
	return `Sub-agent "${name}" finished (done).\nSummary:\n${summary}\nSession: ${sessionFile ?? "(unknown)"}`;
}

async function finishSubagent(r: RunningSubagent, sidecar: ExitSidecar | { type: "error"; exitCode: number; errorMessage?: string }, via: "sidecar" | "crash" | "sentinel"): Promise<void> {
	if (r.finished) return;
	r.finished = true;
	const config = configRef;
	const status: ResultStatus = sidecar.type === "ping" ? "ping" : sidecar.type === "done" ? "done" : "error";

	const lines = readLinesSafe(r.sessionFile);
	const summary = lastAssistantText(lines);
	const errorMessage = sidecar.type === "error" ? sidecar.errorMessage : undefined;
	// Final usage read (from offset 0) — covers the last turn written between
	// the last watch tick and the exit sidecar.
	const usage = readChildUsage(r.sessionFile, 0).usage;

	let keepSurface = false;
	if (status === "error" && config?.cleanup.keepOnError) keepSurface = true;
	if (status !== "error" && config?.cleanup.killSurfaceOnExit === false) keepSurface = true;
	if (!keepSurface) {
		try {
			await ensureBackend().close(r.surface);
		} catch {}
		// close глотает любые ошибки («уже нет»), поэтому след снимаем только по факту
		// отсутствия панели: упавший kill-pane иначе оставил бы живую панель без следа.
		if (!(await ensureBackend().isAlive(r.surface))) dropPaneRecord(r);
	}

	const details: SubagentResultDetails = {
		status,
		name: r.name,
		id: r.id,
		agent: r.agent,
		exitCode: sidecar.exitCode,
		elapsedMs: Date.now() - r.startTime,
		sessionFile: r.sessionFile,
		...(summary ? { summary } : {}),
		...(status === "done" && !summary ? { noSummary: true } : {}),
		...(usage.total > 0 ? { tokens: { input: usage.input, output: usage.output, total: usage.total } } : {}),
		...(usage.cost > 0 ? { costUsd: usage.cost } : {}),
		...(status === "ping" ? { ping: { message: (sidecar as { message?: string }).message ?? "" } } : {}),
		...(status === "error" ? { errorMessage: errorMessage ?? `Surface lost via ${via}; no completion sidecar was written.` } : {}),
	};

	latestCtx?.ui.notify(
		status === "done" ? `subagents: ${r.name} finished${summary ? "" : " (no final answer)"}` : status === "ping" ? `subagents: ${r.name} pings the parent` : `subagents: ${r.name} failed`,
		status === "done" ? "info" : "warning",
	);

	// Steer the result into the parent session and wake the agent.
	// Доставка — последний необратимый шаг: запись убирается из running только
	// после неё, иначе бросок в sendMessage терял ребёнка и сайдкар навсегда
	// (вызывающий по catch откатывает finished и повторяет на следующем тике).
	piRef?.sendMessage(
		{
			customType: RESULT_CUSTOM_TYPE,
			content: resultText(status, r.name, summary, details.ping, details.errorMessage, r.sessionFile),
			display: true,
			details,
		},
		{ triggerTurn: true, deliverAs: "steer" },
	);

	running.delete(r.id);
	updateWidget();
}

function readLinesSafe(file: string): string[] {
	try {
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8").split("\n");
	} catch {
		return [];
	}
}

// ── watch loop ──

export function classifyPhase(r: RunningSubagent, now: number, staleMs: number): RunningSubagent["phase"] {
	const snap = r.lastSnapshot;
	if (!snap) return "starting";
	const age = now - snap.ts;
	const wasBusy = snap.agentActive || snap.turnActive || snap.providerActive || snap.toolActive;
	if (age > staleMs) {
		// A stale snapshot is only alarming if the child was mid-work;
		// an idle "waiting" child legitimately produces no events.
		return wasBusy ? "stalled" : "waiting";
	}
	return wasBusy ? "active" : "waiting";
}

/**
 * Stall notification policy: "first" (never notified yet), "reping" (stall
 * persists and the reping interval elapsed), "none".
 */
export function nextStallAction(
	r: { stallPingSent: boolean; lastStallPingTs?: number },
	now: number,
	config: { watchdog: { stallRepingTicks?: number }; watch: { intervalMs: number } },
): "first" | "reping" | "none" {
	if (!r.stallPingSent) return "first";
	const repingTicks = config.watchdog.stallRepingTicks ?? 0;
	if (repingTicks <= 0) return "none";
	// lastStallPingTs missing (legacy/edge): treat the stall as long enough for a reping.
	if (now - (r.lastStallPingTs ?? 0) >= repingTicks * config.watch.intervalMs) return "reping";
	return "none";
}

/**
 * Sentinel crash-fallback gate: fire when the snapshot is stale for >2×staleMs, or when
 * the child never wrote an activity snapshot (died before the first one, e.g. `pi`
 * crashed at startup) — the latter only after the startTime gate (staleMs) so we don't
 * capture-pane on freshly spawned children.
 */
export function shouldCheckSentinel(
	r: { lastSnapshot?: { ts: number }; startTime: number },
	now: number,
	config: { watchdog: { snapshotStaleMs: number } },
): boolean {
	if (!r.lastSnapshot) return now - r.startTime > config.watchdog.snapshotStaleMs;
	return now - r.lastSnapshot.ts > config.watchdog.snapshotStaleMs * 2;
}

/**
 * Только выход из pi ("quit") имеет право закрыть панели субагентов. Reload и
 * замена сессии (new/resume/fork) роняли работающие прогоны: включение другого
 * расширения = /reload = убить все панели.
 */
export function closesSurfacesOnShutdown(reason: string | undefined): boolean {
	return reason === "quit";
}

/**
 * Old `running` entry for a session being resumed: same sessionFile, not finished, id != newId.
 * The `.exit` sidecar is shared per sessionFile and consumed by the first reader, so only the
 * resumed entry may stay live for that file.
 */
export function findStaleResumedEntry(
	entries: Iterable<{ id: string; sessionFile: string; finished: boolean }>,
	sessionFile: string,
	newId: string,
): { id: string; sessionFile: string; finished: boolean } | undefined {
	for (const e of entries) if (e.sessionFile === sessionFile && e.id !== newId && !e.finished) return e;
	return undefined;
}

// ── след панели (для уборщика панелей-сирот) ──

/** Путь следа: у пути активности суффикс `.activity.json` заменяется на `.pane`; в файле одна строка — pane id. */
export function paneRecordFile(activityFile: string): string {
	return activityFile.replace(/\.activity\.json$/, "") + ".pane";
}

/**
 * След пишется сразу после успешного createSurface: панель уже есть, pi ещё
 * может не подняться — след нужен уборщику и в этом случае. Ошибки fs глотаем:
 * след — удобство, а не условие жизни ребёнка.
 */
export function writePaneRecord(r: { activityFile: string }, paneId: string): void {
	try {
		writeFileSync(paneRecordFile(r.activityFile), `${paneId}\n`, "utf8");
	} catch {}
}

/** Удаляет след там, где зовётся close; отсутствующий файл — не ошибка (лишний drop допустим). */
export function dropPaneRecord(r: { activityFile: string }): void {
	try {
		unlinkSync(paneRecordFile(r.activityFile));
	} catch {}
}

// ── уборщик панелей-сирот ──

/** Панель закрываем, только если следа старше этого срока: меньше — это легитимный старт. */
export const ORPHAN_GRACE_MS = 120_000;

/** За один свип закрываем не больше N панелей: capture-pane и kill-pane — синхронные execFileSync,
 *  двадцать сирот подряд это ~60 процессов и замороженный UI на секунды. Остаток — в следующий свип. */
export const SWEEP_MAX_CLOSES = 5;

/** Значения pane_current_command, когда в панели снова оболочка (login-форма с дефисом обязательна). */
export const SHELL_COMMANDS: Set<string> = new Set(["zsh", "bash", "sh", "fish", "dash", "login"]);

/** Оболочка ли это: список плюс login-форма (`tmux` показывает её как argv[0] с дефисом). */
export const isShellCmd = (cmd: string): boolean => SHELL_COMMANDS.has(cmd) || cmd.startsWith("-");

/** След указывает на панель, созданную СВЕЖЕЕ метки => pane id переиспользован (сервер tmux
 *  перезапустили). Такую панель не трогаем, а след больше никогда не станет нашим — его снимаем.
 *  Якорь в панели — createdSec: точное время панели (tmux ≤ 3.6) или время её сессии
 *  (tmux 3.7+, где pane_created убран) — в обоих случаях оно не позже самой панели. */
export function trailPointsToForeignPane(p: PaneInfo, nowMs: number, ageMs: number): boolean {
	return p.createdSec > Math.floor((nowMs - ageMs) / 1000) + 2; // допуск округления tmux до секунды
}

/**
 * Кандидат на закрытие: панель мертва ИЛИ в ней снова оболочка, следу старше grace,
 * это не наша панель, панель НЕ моложе следа и в неё никто не смотрит. Возраст — защита от
 * переиспользования pane id: после рестарта tmux-сервера адреса идут с %0, и под нашим следом
 * может сидеть свежая чужая оболочка. Всё, что не оболочка и не мертво (vim, node), живым
 * считаем консервативно — чужое не убиваем.
 * livePanes — панели детей, которых родитель ещё опекает (running, !finished): не закрываем
 * никогда, каким бы cmd ни был. Ребёнок, запущенный через `bash launch.sh`, при job control
 * даёт pane_current_command=bash, а живой pi — его потомок: «оболочка» здесь не признак смерти.
 * Мёртвых опекаемых ловит crash-путь/sentinel в watchTick, уборщик им не нужен.
 */
export function orphanCandidate(o: {
	paneId: string;
	nowMs: number;
	ageMs: number;
	graceMs: number;
	selfPane: string;
	panes: Map<string, PaneInfo>;
	isShell: (cmd: string) => boolean;
	livePanes?: Set<string>;
}): boolean {
	if (o.paneId === o.selfPane) return false;
	if (o.livePanes?.has(o.paneId)) return false; // живой ребёнок — опекаем, не подглядываем по cmd
	const p = o.panes.get(o.paneId);
	if (!p) return false; // панели уже нет — молча уберём след
	if (p.watched) return false; // человек смотрит в панель — не закрываем; уйдёт — закроем в следующий свип
	if (o.ageMs < o.graceMs) return false; // стартующий ребёнок
	if (trailPointsToForeignPane(p, o.nowMs, o.ageMs)) return false; // панель новее следа => не наша
	return p.dead || o.isShell(p.cmd);
}

/**
 * Один свип по следам в dir: побитый след не трогаем вообще, след пропавшей панели
 * убираем молча, кандидата отдаём close (проводка сама делает capture-pane, notify и
 * kill-pane) и только тогда снимаем след. Возвращает закрытые pane id.
 */
export function sweepPaneRecords(
	dir: string,
	panes: Map<string, PaneInfo>,
	nowMs: number,
	graceMs: number,
	selfPane: string,
	isShell: (cmd: string) => boolean,
	close: (paneId: string, trailFile: string, ageMs: number) => boolean | void,
	livePanes?: Set<string>,
): string[] {
	const closed: string[] = [];
	let files: string[] = [];
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".pane"));
	} catch {
		return closed;
	}
	for (const f of files) {
		const file = join(dir, f);
		let paneId = "";
		let ageMs = 0;
		try {
			paneId = readFileSync(file, "utf8").trim();
			if (!/^%\d+$/.test(paneId)) continue; // побитый след: ни панели, ни файла не касаемся
			ageMs = nowMs - statSync(file).mtimeMs;
		} catch {
			continue;
		}
		if (!panes.has(paneId)) {
			try { unlinkSync(file); } catch {} // панели нет в tmux — след долой, шума нет
			continue;
		}
		const p = panes.get(paneId)!;
		if (trailPointsToForeignPane(p, nowMs, ageMs)) {
			try { unlinkSync(file); } catch {} // след навсегда чужой — молча снимаем, панели не касаемся
			continue;
		}
		if (!orphanCandidate({ paneId, nowMs, ageMs, graceMs, selfPane, panes, isShell, livePanes })) continue;
		let closedNow: boolean | void;
		try {
			closedNow = close(paneId, f, ageMs);
		} catch {
			continue;
		} // close упал — след остаётся, попробуем в следующий свип
		if (closedNow === false) continue; // close сам снимет след после подтверждения смерти панели
		try { unlinkSync(file); } catch {}
		closed.push(paneId);
	}
	return closed;
}

/**
 * Уборка НАШИХ осиротевших панелей: след → один снимок панелей → кандидата закрыть,
 * хвост экрана в уведомление. Чужие панели (не из нашего каталога следов) не трогаем никогда.
 */
let sweepInFlight = false;

async function sweepOrphanPanes(): Promise<void> {
	// session_start и тиковый свип могут пересечься: второй заход ничего нового не увидит,
	// а синхронные tmux-вызовы сложились бы в очередь на паузу UI.
	if (sweepInFlight) return;
	sweepInFlight = true;
	try {
		const ctx = latestCtx;
		const dir = artifactDir();
		if (!ctx || !dir) return;
		const b = ensureBackend();
		const panes = await b.listPanes();
		if (panes.size === 0) return; // tmux не ответил (или панелей нет) — решений не принимаем
		const self = process.env.TMUX_PANE ?? "";
		// Панели живых детей, за которыми следим отсюда: у запуска через bash лидер группы —
		// bash, и tmux показывает cmd=bash даже когда pi внутри жив. Для уборщика они невидимы.
		const livePanes = new Set(
			[...running.values()].filter((r) => !r.finished && r.surface.target).map((r) => r.surface.target),
		);
		let quota = SWEEP_MAX_CLOSES;
		sweepPaneRecords(dir, panes, Date.now(), ORPHAN_GRACE_MS, self, isShellCmd, (paneId, trailFile, ageMs) => {
			if (quota-- <= 0) throw new Error("квота свипа исчерпана — остаток в следующий свип");
			const who = trailFile.replace(/\.pane$/, "").replace(/-[^-]+$/, "");
			// capture-pane до kill-pane: бэкенд выполняет tmux-вызов синхронно внутри, поэтому
			// порядок вызовов здесь и есть порядок действий в tmux (уведомление придёт следом).
			void b.captureTail({ kind: "pane", target: paneId }, 8).then((tail) => {
				ctx.ui.notify(`subagents: закрыл панель ${paneId} (${who}): pi вышел ${Math.max(1, Math.round(ageMs / 60_000))} мин назад · ${tail.trimEnd().split("\n").slice(-3).join(" \u23ce ")}`, "info");
			});
			// shortcut был: close глотает ошибки kill-pane, след снимался всегда —
			// живая панель без следа становилась невидима уборщику навсегда.
			// Теперь след снимается только после подтверждения отсутствия панели;
			// не подтвердилось — след жив, следующий свип повторит попытку.
			void (async () => {
				await b.close({ kind: "pane", target: paneId });
				if (await b.isAlive({ kind: "pane", target: paneId })) return;
				try {
					unlinkSync(join(dir, trailFile));
				} catch {}
			})().catch(() => {});
			return false;
		}, livePanes);
	} finally {
		sweepInFlight = false;
	}
}

async function watchTick(): Promise<void> {
	tickCount += 1;
	if (tickCount % 30 === 0) refreshConfig();
	// Раз в 20 тиков убираем сирот: пока есть живые дети, их панели могут умирать молча.
	if (tickCount % 20 === 0) await sweepOrphanPanes().catch(() => {});
	const config = configRef;
	if (!config) return;
	const live = [...running.values()].filter((r) => !r.finished);
	if (live.length === 0) {
		lastWidgetJson = "";
		updateWidget();
		stopWatch(); // последний субагент завершился — до следующего spawn таймер не нужен
		return;
	}

	const now = Date.now();
	let statuses: Map<string, boolean> | null = null;
	try {
		statuses = await ensureBackend().batchStatus(live.map((r) => r.surface));
	} catch {
		// tmux не ответил: в этом тике решений о смерти не принимаем —
		// один неудачный exec не должен хоронить живые панели.
		statuses = null;
	}

	for (const r of live) {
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

		if (statuses) {
			let alive = statuses.get(r.surface.target) ?? false;
			if (!alive) {
				// Негатив батча перепроверяем отдельным снимком: решение «ребёнок
				// разбился» стоит живой панели с оплаченной работой, а isAlive
				// глотает сбои, поэтому берём тот же batchStatus — он бросает при
				// недоступном tmux, и тогда считаем живым до следующего тика.
				try {
					const recheck = await ensureBackend().batchStatus([r.surface]);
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
				latestCtx?.ui.notify(`subagents: ${r.name} looks stalled (no activity snapshot for ${Math.round(config.watchdog.snapshotStaleMs / 1000)}s)`, "warning");
			} else if (stallAction === "reping") {
				r.lastStallPingTs = now;
				const stallSec = Math.round((now - (r.lastSnapshot?.ts ?? now)) / 1000);
				latestCtx?.ui.notify(`subagents: ${r.name} still stalled (no snapshot for ${stallSec}s)`, "warning");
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
			const tail = await ensureBackend().captureTail(r.surface, 100);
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
		lastWidgetJson = "";
		updateWidget();
	} else {
		updateWidget();
	}
}

function refreshConfig(): void {
	if (!latestCtx) return;
	configRef = loadConfig({ cwd: latestCtx.cwd, projectTrusted: latestCtx.isProjectTrusted() });
}

/** Таймер нужен, только пока живёт хотя бы один субагент: без него тик вхолостую
 * будит процесс раз в секунду на весь срок сессии. */
function startWatch(): void {
	if (watchTimer) return;
	watchTimer = setInterval(() => {
		void watchTick().catch(() => {});
	}, configRef?.watch.intervalMs ?? 1000);
	watchTimer.unref();
}

function stopWatch(): void {
	if (!watchTimer) return;
	clearInterval(watchTimer);
	watchTimer = undefined;
}

// ── spawn ──

export interface SpawnParams {
	task: string;
	name?: string;
	agent?: string;
	fork?: boolean;
	interactive?: boolean;
	model?: string;
	thinking?: string;
	systemPrompt?: string;
	skills?: string;
	tools?: string;
	cwd?: string;
}

export type SpawnOutcome =
	| { ok: true; id: string; name: string; sessionFile: string; surface: string }
	| { ok: false; error: string; code?: "disabled" | "backend" | "limit" | "unknown-agent" | "no-session" | "error" };

export function buildLaunchScript(opts: {
	r: RunningSubagent;
	def: AgentDefinition | undefined;
	params: SpawnParams;
	childCwd: string;
	model: string | undefined;
	systemPromptFile?: string;
	childSessionFile: string;
	resumeMessage?: string;
	autoExit: boolean;
	childExtensions?: "none" | "all";
}): string {
	const { r, def, params, childCwd, model, systemPromptFile, childSessionFile, resumeMessage, autoExit } = opts;
	const skills = (params.skills ?? def?.skills ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);

	const parts: string[] = ["pi", "--session", childSessionFile, "-e", CHILD_SCRIPT];
	// Deterministic child environment: global extensions can block the child
	// (trust dialogs, interactive prompts) and are a recursion surface. Switch
	// to "all" via config child.extensions when the sub-agent needs them.
	if (opts.childExtensions !== "all") parts.push("--no-extensions");
	// Opt-in recursive spawning: the child loads the parent extension back and
	// keeps the spawning tools (guard env lets the extension register them).
	const spawning = def?.spawning === true;
	if (spawning) parts.push("-e", PARENT_SCRIPT);
	if (model) parts.push("--model", model);
	const allowlist = buildChildToolAllowlist(def, params.tools, { spawning });
	if (allowlist) parts.push("--tools", allowlist);
	// The child must never see parent-side spawning tools unless its agent
	// definition opts in (defense in depth; deny-tools always applies).
	const deny = (def?.denyTools ?? "")
		.split(",")
		.map((t) => t.trim())
		.filter(Boolean);
	const excluded = spawning ? deny : [...PARENT_TOOLS.split(","), ...deny];
	if (excluded.length > 0) parts.push("--exclude-tools", excluded.join(","));
	if (systemPromptFile) parts.push("--append-system-prompt", systemPromptFile);
	parts.push("--");
	for (const skill of skills) parts.push(`/skill:${skill}`);
	const prompt = params.task ?? resumeMessage ?? "";
	if (prompt) parts.push(prompt);

	const quoted = parts.map((p) => (p.includes(" ") ? quote(p) : p)).join(" ");
	// PI_CMDER_ROLE=agent — дочерняя панель не должна претендовать на роль conductor'а проекта (лок .pi/pipeline/conductor.lock в pi-commander).
	const envPrefix = [
		`PI_SUBAGENTS_CHILD_ID=${r.id}`,
		`PI_SUBAGENTS_ACTIVITY_FILE=${quote(r.activityFile)}`,
		`PI_SUBAGENTS_SESSION_FILE=${quote(r.sessionFile)}`,
		`PI_SUBAGENTS_AUTO_EXIT=${autoExit ? "1" : "0"}`,
		"PI_CMDER_ROLE=agent",
		...(spawning ? ["PI_SUBAGENTS_SPAWNING=1"] : []),
	].join(" ");

	return [
		"#!/bin/bash",
		`# subagent launch: ${r.name} (id ${r.id})`,
		`cd ${quote(childCwd)}`,
		`${envPrefix} ${quoted}`,
		`echo "__SUBAGENT_EXIT_$?"`,
	].join("\n");
}

export function isDisabledFlag(pi: ExtensionAPI): boolean {
	try {
		return isDisabled(process.env, pi.getFlag("subagents-disabled"));
	} catch {
		return isDisabled(process.env);
	}
}

export async function spawnAgentInternal(params: SpawnParams, pi: ExtensionAPI): Promise<SpawnOutcome> {
	const ctx = latestCtx;
	if (!ctx) return { ok: false, error: "Subagents are not ready yet (session not started).", code: "error" };
	const config = configRef ?? (configRef = loadConfig({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() }));

	if (isDisabledFlag(pi)) {
		return { ok: false, error: "Subagents are disabled (PI_SUBAGENTS_DISABLED=1 or --subagents-disabled).", code: "disabled" };
	}

	const def = params.agent ? resolveAgent(ctx.cwd, params.agent) : undefined;
	if (params.agent && !def) {
		const available = discoverAgents(ctx.cwd).map((d) => d.name).join(", ") || "(none)";
		return { ok: false, error: `Unknown agent "${params.agent}". Available: ${available}`, code: "unknown-agent" };
	}

	const probe = await ensureBackend().probe();
	if (!probe.ok) {
		return {
			ok: false,
			error: `Subagents need pi to run inside tmux (${probe.detail ?? "tmux unavailable"}). Start pi with: tmux new -A -s ${quote(config.tmux.sessionName)} '${config.tmux.sessionCommand}'.`,
			code: "backend",
		};
	}

	const liveCount = [...running.values()].filter((r) => !r.finished).length;
	if (liveCount >= config.limits.maxConcurrent) {
		return { ok: false, error: `Concurrency limit reached (${config.limits.maxConcurrent}). Wait for a sub-agent to finish.`, code: "limit" };
	}

	const parentSessionFile = ctx.sessionManager.getSessionFile();
	if (!parentSessionFile) {
		return { ok: false, error: "No parent session file available.", code: "no-session" };
	}

	const id = newId();
	const name = params.name?.trim() || def?.name || "subagent";
	const childCwd = resolveChildCwd(def, params.cwd, ctx.cwd);
	const mode: SessionMode = resolveSessionMode(def, params.fork);
	// Auto-exit is the default contract ("result is delivered automatically").
	// Interactive agents (auto-exit: false) rely on agent_done instead.
	const autoExit = def?.autoExit ?? true;
	const interactive = params.interactive ?? def?.interactive ?? !autoExit;

	const branchEntries =
		mode === "fork" ? ((ctx.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>).filter((e) => e?.type !== "session")) : undefined;

	const session = createChildSession({
		mode,
		// getSessionDir() is the per-cwd subdir of the sessions root (session.ts).
		sessionsRoot: sessionsRootFor(ctx.sessionManager.getSessionDir()),
		cwd: childCwd,
		parentSessionFile,
		parentBranchEntries: branchEntries,
	});

	const dir = artifactDir() ?? join(ctx.sessionManager.getSessionDir(), "artifacts");
	mkdirSync(dir, { recursive: true });
	const r: RunningSubagent = {
		id,
		name,
		agent: params.agent,
		task: params.task,
		surface: { kind: "pane", target: "" },
		sessionFile: session.file,
		activityFile: join(dir, `${slugify(name)}-${id}.activity.json`),
		launchScript: join(dir, `${slugify(name)}-${id}.launch.sh`),
		startTime: Date.now(),
		autoExit,
		interactive,
		phase: "starting",
		stallPingSent: false,
		finished: false,
	};

	// Reserve the slot immediately (synchronously after the limit check) so that
	// concurrent spawn calls cannot all pass the check against a stale count.
	running.set(id, r);
	startWatch();
	updateWidget();

	let surface;
	try {
		surface = await ensureBackend().createSurface({ name });
	} catch (err) {
		running.delete(id);
		updateWidget();
		try {
			unlinkSync(session.file);
		} catch {}
		return { ok: false, error: `Failed to create tmux surface: ${(err as Error).message}`, code: "backend" };
	}
	r.surface = surface;
	// Панель есть, pi ещё может не подняться — след обязан существовать уже сейчас.
	writePaneRecord(r, surface.target);

	let systemPromptFile: string | undefined;
	const systemPrompt = [def?.body || params.systemPrompt, autoExit ? FINAL_REPORT_PROMPT : COMPLETION_PROTOCOL_PROMPT]
		.filter(Boolean)
		.join("\n\n");
	if (systemPrompt) {
		systemPromptFile = join(dir, `${slugify(name)}-${id}.systemprompt.md`);
		writeFileSync(systemPromptFile, systemPrompt, "utf8");
	}

	const model = params.model ?? def?.model;
	const thinking = params.thinking ?? def?.thinking;
	const modelArg = model ? `${model}${thinking ? `:${thinking}` : ""}` : undefined;

	const script = buildLaunchScript({
		r,
		def,
		params,
		childCwd,
		model: modelArg,
		systemPromptFile,
		childSessionFile: session.file,
		autoExit,
		childExtensions: config.child?.extensions,
	});
	writeFileSync(r.launchScript, script, "utf8");

	try {
		// Smart shell-ready: wait for a prompt marker (max shellReadyMs), then send.
		await waitForShellReady(ensureBackend(), surface, config.tmux.shellReadyMs);
		await ensureBackend().sendCommand(surface, r.launchScript);
	} catch (err) {
		running.delete(id);
		updateWidget();
		try {
			await ensureBackend().close(surface);
		} catch {}
		if (!(await ensureBackend().isAlive(surface))) dropPaneRecord(r);
		return { ok: false, error: `Failed to launch sub-agent: ${(err as Error).message}`, code: "error" };
	}

	return { ok: true, id, name, sessionFile: session.file, surface: surface.target };
}

// ── tmux handoff (pi started outside tmux) ──

function handoffPossible(ctx: ExtensionContext): boolean {
	return (
		!isDisabled(process.env) &&
		ctx.mode === "tui" &&
		!process.env.TMUX &&
		!process.env[HANDOFF_GUARD_ENV] &&
		(configRef?.tmux.handoff ?? "ask") !== "never"
	);
}

function runTmuxHandoffInner(ctx: ExtensionContext, config: SubagentsConfig): void {
	const sessionName = config.tmux.sessionName;
	// Prefer the explicit session file (deterministic continuation) over
	// "most recent session in cwd" — the latter can be a stale/foreign session.
	let sessionCommand = config.tmux.sessionCommand;
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (sessionFile && existsSync(sessionFile)) {
		sessionCommand = `pi --session ${quote(sessionFile)}`;
	}
	// tmux вызывается СИНХРОННО до shutdown pi: у detached spawn провал
	// new-session был невидим (child.on("error") глушён, sleep 0.3 до exec),
	// и пользователь терял сессию с обещанием «session continues».
	try {
		execFileSync("env", [`${HANDOFF_GUARD_ENV}=1`, "tmux", "new-session", "-d", "-A", "-s", sessionName, sessionCommand], { stdio: "inherit" });
	} catch (err) {
		ctx.ui.notify(`subagents: tmux handoff failed: ${(err as Error).message}`, "error");
		return;
	}
	ctx.ui.notify("Restarting pi inside tmux — the session continues...", "info");
	ctx.shutdown();
}

/** Seam для тестов: config передаётся явно, по умолчанию — живой configRef. */
export function runTmuxHandoff(ctx: ExtensionContext, config?: SubagentsConfig): void {
	const cfg = config ?? configRef;
	if (!cfg) return;
	runTmuxHandoffInner(ctx, cfg);
}

async function maybeHandoff(ctx: ExtensionContext): Promise<void> {
	// yolo: никто не ответит на вопрос «перезапустить ли pi в tmux» — не спрашиваем
	// и сами в tmux не переезжаем (см. extensions/yolo).
	if (isYolo()) return;
	if (!handoffPossible(ctx)) return;
	const config = configRef!;
	if (config.tmux.handoff === "auto") {
		runTmuxHandoff(ctx);
		return;
	}
	const choice = await ctx.ui.select(
		"Subagents: pi runs outside tmux",
		[
			`Restart pi inside tmux (session continues, attach: tmux a -t ${config.tmux.sessionName})`,
			"Not now",
			"Never ask again",
		],
	).catch(() => undefined);
	if (choice?.startsWith("Restart")) {
		runTmuxHandoff(ctx);
	} else if (choice?.startsWith("Never")) {
		if (persistHandoffPreference("never")) {
			ctx.ui.notify("subagents: tmux handoff disabled (tmux.handoff: never in ~/.pi/agent/subagents.json)", "info");
		}
	}
}

// ── /subagents doctor ──

export interface DoctorCheck {
	name: string;
	ok: boolean;
	warn?: boolean;
	detail?: string;
}

export function renderDoctorReport(checks: DoctorCheck[]): string {
	return checks
		.map((c) => {
			const mark = c.ok ? "✓" : c.warn ? "!" : "✗";
			return `${mark} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`;
		})
		.join("\n");
}

export async function collectDoctor(opts: { cwd?: string } = {}): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	const env = process.env;

	const tmuxV = await execFileAsync("tmux", ["-V"]);
	checks.push({ name: "tmux binary", ok: tmuxV.ok, detail: tmuxV.ok ? tmuxV.stdout : tmuxV.error });

	const inTmux = !!env.TMUX;
	checks.push({
		name: "pi inside tmux",
		ok: inTmux,
		warn: !inTmux,
		detail: inTmux ? `pane ${env.TMUX_PANE ?? "?"}` : "not in tmux — spawn will fail until handoff",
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

	const ctx = latestCtx;
	const cwd = opts.cwd ?? ctx?.cwd;
	const config = cwd ? configRef ?? loadConfig({ cwd, projectTrusted: ctx?.isProjectTrusted() ?? false }) : undefined;
	const sources = [globalConfigPath(), cwd ? projectConfigPath(cwd) : undefined].filter(
		(p): p is string => typeof p === "string" && existsSync(p),
	);
	checks.push({
		name: "config",
		ok: !!config,
		detail: config
			? `${sources.length ? sources.join(" + ") : "defaults"} · maxConcurrent=${config.limits.maxConcurrent} · handoff=${config.tmux.handoff} · child.extensions=${config.child.extensions} · shellReadyMs=${config.tmux.shellReadyMs}`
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

let piRef: ExtensionAPI | undefined;

export default function subagentsExtension(pi: ExtensionAPI): void {
	piRef = pi;

	// Child sessions never get parent tools (recursion guard) — unless their
	// agent definition opted into recursive spawning (PI_SUBAGENTS_SPAWNING=1,
	// set by the launch script for `spawning: true` agents).
	if (process.env.PI_SUBAGENTS_CHILD_ID && process.env.PI_SUBAGENTS_SPAWNING !== "1") return;

	pi.registerFlag("subagents-disabled", { description: "Disable the subagents extension for this run.", type: "boolean", default: false });

	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		refreshConfig();
		// Панели переживают reload (см. closesSurfacesOnShutdown), а running —
		// reload модуля через globalThis-стейдж: возвращаем их под наблюдение.
		if ([...running.values()].some((r) => !r.finished)) {
			lastWidgetJson = ""; // виджет снесён разрывом сессии — перерисовать принудительно
			startWatch();
			updateWidget();
		}
		void maybeHandoff(ctx); // watch стартует при первом spawn (см. startWatch)
		// Следы прошлых прогонов убираем сразу при старте сессии: дети могут так и не появиться,
		// а таймер watchа без детей не крутится (см. watchTick / stopWatch).
		void sweepOrphanPanes().catch(() => {});
	});

	pi.on("session_shutdown", (event) => {
		stopWatch();
		// Панели закрываем только при выходе из pi: /reload (включили другое
		// расширение) ронял работающие прогоны, а работа субагента уже оплачена.
		if (closesSurfacesOnShutdown(event.reason)) {
			for (const r of [...running.values()]) {
				if (r.finished) continue;
				// обработчик не async (пи ждёт его синхронно) — проверка «панели нет» в then-цепочке
				const b = ensureBackend();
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
			"Spawn a sub-agent in a dedicated tmux pane. This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. When the sub-agent finishes, its result is AUTOMATICALLY delivered as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT fabricate, assume, or summarize results after calling this tool. After spawning, either end your turn immediately or work on other independent tasks (including spawning more sub-agents in parallel).",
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
						text: `Sub-agent "${outcome.name}" started (id ${outcome.id}, pane ${outcome.surface}). It runs in its own tmux pane/window. When it finishes, its result is delivered automatically as a steer message — do not poll.`,
					},
				],
				details: td({ status: "started", id: outcome.id, name: outcome.name, sessionFile: outcome.sessionFile, surface: outcome.surface }),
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
			const ctx = latestCtx;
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
			"Send Escape to the active turn of a running sub-agent, cancelling the in-progress model turn. The sub-agent session stays alive (pane, session file, watch loop) and returns to waiting; use resume_agent to continue it.",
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
				await ensureBackend().sendEscape(match.surface);
			} catch (err) {
				return { content: [{ type: "text", text: `Interrupt failed: ${(err as Error).message}` }], details: td({ error: (err as Error).message }) };
			}
			match.stallPingSent = false;
			latestCtx?.ui.notify(`subagents: ${match.name} interrupted (turn cancelled)`, "info");
			return { content: [{ type: "text", text: `Interrupted "${match.name}" — its session is still alive and waiting.` }], details: td({ status: "interrupted", id: match.id }) };
		},
	});

	pi.registerTool({
		name: "resume_agent",
		label: "resume_agent",
		description:
			"Resume a previous sub-agent session in a new tmux pane (async). Use when a sub-agent pinged you for help (answer with `message`), or to continue a finished/aborted session from its session file.",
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
			if (!existsSync(sessionPath)) {
				return { content: [{ type: "text", text: `Session file not found: ${sessionPath}` }], details: td({ error: "no-session-file" }) };
			}
			const ctx = latestCtx;
			if (!ctx) return { content: [{ type: "text", text: "Not ready." }], details: td({ error: "not-ready" }) };

			const cfg = configRef ?? (configRef = loadConfig({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() }));
			const liveCount = [...running.values()].filter((x) => !x.finished).length;
			if (liveCount >= cfg.limits.maxConcurrent) {
				return { content: [{ type: "text", text: `Concurrency limit reached (${cfg.limits.maxConcurrent}). Wait for a sub-agent to finish.` }], details: td({ error: "limit" }) };
			}

			// Child cwd comes from the session header.
			let childCwd = ctx.cwd;
			const headerLine = readLinesSafe(sessionPath)[0];
			try {
				const header = JSON.parse(headerLine);
				if (typeof header?.cwd === "string" && existsSync(header.cwd)) childCwd = header.cwd;
			} catch {}

			const id = newId();
			const displayName = name?.trim() || `Resume ${basenameSafe(sessionPath)}`;
			const dir = artifactDir() ?? join(ctx.sessionManager.getSessionDir(), "artifacts");
			mkdirSync(dir, { recursive: true });
			const r: RunningSubagent = {
				id,
				name: displayName,
				task: message ?? "(resumed session)",
				surface: { kind: "pane", target: "" },
				sessionFile: sessionPath,
				activityFile: join(dir, `resume-${id}.activity.json`),
				launchScript: join(dir, `resume-${id}.launch.sh`),
				startTime: Date.now(),
				autoExit: autoExit ?? true,
				interactive: (autoExit ?? true) === false,
				phase: "starting",
				stallPingSent: false,
				finished: false,
			};

			// Replace the old unfinished entry for the same sessionFile (e.g. the interrupted
			// original interactive one): the `.exit` sidecar is shared per sessionFile and consumed
			// by the first reader, so it must not win the finished race against the resumed entry.
			// Its pane is intentionally left alive (may be a still-useful interactive pane).
			const stale = findStaleResumedEntry(running.values(), sessionPath, id);
			if (stale) {
				running.delete(stale.id);
				updateWidget();
			}

			// Reserve the concurrency slot before the first await (see spawn path).
			running.set(id, r);
			startWatch();
			updateWidget();

			let surface;
			try {
				surface = await ensureBackend().createSurface({ name: displayName });
			} catch (err) {
				running.delete(id);
				updateWidget();
				return { content: [{ type: "text", text: `Failed to create tmux surface: ${(err as Error).message}` }], details: td({ error: "surface" }) };
			}
			r.surface = surface;
			// См. spawn-путь: след нужен сразу после создания панели.
			writePaneRecord(r, surface.target);

			const script = buildLaunchScript({
				r,
				def: undefined,
				params: { task: message ?? "" },
				childCwd,
				model: undefined,
				childSessionFile: sessionPath,
				resumeMessage: message,
				autoExit: r.autoExit,
				childExtensions: configRef?.child?.extensions,
			});
			writeFileSync(r.launchScript, script, "utf8");

			try {
				await waitForShellReady(ensureBackend(), surface, configRef?.tmux.shellReadyMs ?? 700);
				await ensureBackend().sendCommand(surface, r.launchScript);
			} catch (err) {
				running.delete(id);
				updateWidget();
				try {
					await ensureBackend().close(surface);
					if (!(await ensureBackend().isAlive(surface))) dropPaneRecord(r);
				} catch {}
				return { content: [{ type: "text", text: `Resume failed: ${(err as Error).message}` }], details: td({ error: (err as Error).message }) };
			}
			return {
				content: [{ type: "text", text: `Resumed sub-agent "${displayName}" (id ${id}, pane ${surface.target}). Result arrives automatically as a steer message.` }],
				details: td({ status: "resumed", id, sessionFile: sessionPath }),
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
				ctx.ui.notify(`subagents: spawned "${outcome.name}" (pane ${outcome.surface})`, "info");
			} else {
				ctx.ui.notify(`subagents: ${outcome.error}`, "error");
			}
		},
	});

	pi.registerCommand("subagents", {
		description: "Subagents utilities: /subagents doctor (environment self-check)",
		async handler(args, ctx) {
			const cmd = (args ?? "").trim().split(/\s+/)[0];
			if (!cmd || cmd === "help") {
				ctx.ui.notify("subagents: usage: /subagents doctor", "info");
				return;
			}
			if (cmd !== "doctor") {
				ctx.ui.notify(`subagents: unknown sub-command "${cmd}" (available: doctor)`, "error");
				return;
			}
			const checks = await collectDoctor();
			const failed = checks.filter((c) => !c.ok).length;
			piRef?.sendMessage({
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
				ctx.ui.notify(`subagents: iterate spawned "${outcome.name}" (pane ${outcome.surface}) — it sees the full conversation`, "info");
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
				`Phase 1/4 (planner) is running (pane ${outcome.surface}).`,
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
			ctx.ui.notify(`subagents: /plan started — planner running (pane ${outcome.surface})`, "info");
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
		lines.push(theme.fg("dim", `Session:  ${d.sessionFile}`));
		lines.push(theme.fg("dim", `Resume:   pi --resume ${d.sessionFile}`));
		return new Text(lines.join("\n"), 0, 0);
	});

	pi.registerMessageRenderer(REPORT_CUSTOM_TYPE, (message, _env, theme) => {
		const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
		return new Text(theme.fg("dim", text), 0, 0);
	});
}

function basenameSafe(file: string): string {
	const base = file.split("/").pop() ?? file;
	return base.length > 24 ? `…${base.slice(-24)}` : base;
}
