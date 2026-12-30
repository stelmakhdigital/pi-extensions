/**
 * Shared types for the subagents extension (parent, child, tmux backend).
 */

/** A controllable terminal surface: a tmux pane or a headless child process. */
export interface SurfaceRef {
	kind: "pane" | "process";
	/** tmux pane id (%N) for panes; the child pid (decimal string) for processes. */
	target: string;
}

export type BackendId = "tmux" | "headless";

export interface MuxProbe {
	ok: boolean;
	detail?: string;
}

/**
 * Backend contract. tmux (visible pane) and headless (detached child process)
 * are selected per spawn through the `surface` config policy; tmux-only steps
 * (shell-ready wait, pane trail) are keyed off `kind` in the launch path.
 */
export interface MuxBackend {
	id: BackendId;
	probe(): Promise<MuxProbe>;
	createSurface(opts: { name: string; sourcePane?: string }): Promise<SurfaceRef>;
	/** Type a pre-built launch script path into the surface and press Enter. */
	sendCommand(surface: SurfaceRef, scriptPath: string): Promise<void>;
	sendText?(surface: SurfaceRef, text: string): Promise<void>;
	sendEscape(surface: SurfaceRef): Promise<void>;
	isAlive(surface: SurfaceRef): Promise<boolean>;
	captureTail(surface: SurfaceRef, lines?: number): Promise<string>;
	close(surface: SurfaceRef): Promise<void>;
	/** One batched probe for all surfaces (single multiplexer call). */
	batchStatus(surfaces: SurfaceRef[]): Promise<Map<string, boolean>>;
	/** Один вызов list-panes -a: состояние всех панелей сервера (для уборщика сирот). */
	listPanes(): Promise<Map<string, PaneInfo>>;
}

/** Снимок панели для уборщика: мертва ли, что в ней крутится, когда создана (unix-секунды).
 *  createdSec нужен потому, что pane id после рестарта сервера переиспользуются с %0.
 *  Это точно время панели там, где tmux даёт pane_created (≤ 3.6), и время её
 *  сессии там, где его убрали (3.7+): выражение «не позже панели» от этого не меняется. */
export interface PaneInfo {
	dead: boolean;
	cmd: string;
	createdSec: number;
	/** Клиент смотрит в эту панель прямо сейчас (прикреплён + активное окно + активная панель). */
	watched: boolean;
}

export type SubagentPhase = "starting" | "active" | "waiting" | "stalled";

/** Activity snapshot written by the child extension (throttled, atomic). */
export interface ActivitySnapshot {
	v: 1;
	childId: string;
	seq: number;
	ts: number;
	agentActive: boolean;
	turnActive: boolean;
	providerActive: boolean;
	toolActive: boolean;
	toolName?: string;
}

/** Exit sidecar written by the child next to its session file. */
export type ExitSidecar =
	| { type: "done"; exitCode: number; summary?: string }
	| { type: "ping"; exitCode: number; message: string }
	| { type: "error"; exitCode: number; errorMessage?: string };

export interface RunningSubagent {
	id: string;
	name: string;
	agent?: string;
	task: string;
	surface: SurfaceRef;
	/** Which backend owns this surface (a parent may mix panes and headless children). */
	backendId: BackendId;
	sessionFile: string;
	activityFile: string;
	launchScript: string;
	startTime: number;
	autoExit: boolean;
	interactive: boolean;
	phase: SubagentPhase;
	/**
	 * Index of the child's FIRST OWN line in its session file (fork mode:
	 * header + copied parent history precede it). Summary/has-text fallbacks
	 * read only lines at/after this index — copied parent entries are not the
	 * child's answer. 0 for live/lineage seeds.
	 */
	forkBase?: number;
	lastSnapshot?: ActivitySnapshot;
	stallPingSent: boolean;
	/** Timestamp of the last stall notification (for reping). */
	lastStallPingTs?: number;
	/** Timestamp of the maxRuntimeMs escape escalation (kill happens after the grace). */
	timeoutEscalatedTs?: number;
	/** Git worktree the child was launched in (worktree: true spawns). */
	worktree?: { path: string; branch: string };
	finished: boolean;
	/** Cumulative child token usage, read incrementally from the session jsonl. */
	usage?: { input: number; output: number; cacheRead: number; total: number; cost: number; offset: number };
}

export type ResultStatus = "done" | "ping" | "error";

/** Structured result delivered to the parent as a custom message. */
export interface SubagentResultDetails {
	status: ResultStatus;
	name: string;
	id: string;
	agent?: string;
	exitCode: number;
	elapsedMs: number;
	sessionFile: string;
	summary?: string;
	/** done but the child wrote no final text answer (use resume_agent to ask for a report). */
	noSummary?: boolean;
	tokens?: { input: number; output: number; total: number };
	costUsd?: number;
	ping?: { message: string };
	errorMessage?: string;
	worktree?: { path: string; branch: string };
}

/** Frontmatter subset supported for `.pi/agents/*.md` definitions. */
export interface AgentDefinition {
	name: string;
	description?: string;
	body: string;
	model?: string;
	thinking?: string;
	tools?: string;
	skills?: string;
	sessionMode: "standalone" | "lineage" | "fork";
	autoExit: boolean;
	interactive: boolean;
	cwd?: string;
	/** Comma-separated tools to exclude from the child (--exclude-tools). */
	denyTools?: string;
	/** Allow this agent to spawn sub-agents itself (recursive spawning, opt-in). */
	spawning?: boolean;
	source: "project" | "global" | "bundled";
	file: string;
}

export type SessionMode = "standalone" | "lineage" | "fork";
