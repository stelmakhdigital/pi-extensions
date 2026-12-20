/**
 * Shared types for the subagents extension (parent, child, tmux backend).
 */

/** A controllable terminal surface in the multiplexer (tmux pane). */
export interface SurfaceRef {
	kind: "pane";
	/** tmux pane id (%N). */
	target: string;
}

export interface MuxProbe {
	ok: boolean;
	detail?: string;
}

/**
 * Backend contract. v1 ships a single tmux implementation; future multiplexers
 * plug in here and are selected through configuration.
 */
export interface MuxBackend {
	id: string;
	probe(): Promise<MuxProbe>;
	createSurface(opts: { name: string }): Promise<SurfaceRef>;
	/** Type a pre-built launch script path into the surface and press Enter. */
	sendCommand(surface: SurfaceRef, scriptPath: string): Promise<void>;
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
	| { type: "done"; exitCode: number }
	| { type: "ping"; exitCode: number; message: string }
	| { type: "error"; exitCode: number; errorMessage?: string };

export interface RunningSubagent {
	id: string;
	name: string;
	agent?: string;
	task: string;
	surface: SurfaceRef;
	sessionFile: string;
	activityFile: string;
	launchScript: string;
	startTime: number;
	autoExit: boolean;
	interactive: boolean;
	phase: SubagentPhase;
	lastSnapshot?: ActivitySnapshot;
	stallPingSent: boolean;
	/** Timestamp of the last stall notification (for reping). */
	lastStallPingTs?: number;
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
