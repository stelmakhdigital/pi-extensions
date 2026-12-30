import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type AgentTransport = "rpc" | "tmux" | "headless";
export type AgentRunState = "starting" | "ready" | "running" | "waiting" | "stalled" | "done" | "error" | "dead";

export interface AgentHandle {
	id: string;
	name: string;
	transport: AgentTransport;
	taskId?: string;
	parentId?: string;
	role?: string;
	sessionFile: string;
	sessionDir: string;
	pid?: number;
	surface?: string;
	worktree?: { path: string; branch: string };
	createdAt: string;
}

export interface AgentStatus extends AgentHandle {
	state: AgentRunState;
	lastEventAt?: string;
	lastSettledAt?: string;
	currentTool?: string;
	error?: string;
	queueLength?: number;
}

export const AGENT_TRANSPORTS: readonly AgentTransport[] = ["rpc", "tmux", "headless"];
export const AGENT_RUN_STATES: readonly AgentRunState[] = ["starting", "ready", "running", "waiting", "stalled", "done", "error", "dead"];

export function isAgentTransport(value: unknown): value is AgentTransport {
	return typeof value === "string" && (AGENT_TRANSPORTS as readonly string[]).includes(value);
}

function isSafeId(id: unknown): id is string {
	return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
}

function isAgentStatus(value: unknown): value is AgentStatus {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return isSafeId(record.id)
		&& typeof record.name === "string"
		&& isAgentTransport(record.transport)
		&& typeof record.sessionFile === "string"
		&& typeof record.sessionDir === "string"
		&& typeof record.createdAt === "string"
		&& typeof record.state === "string"
		&& (AGENT_RUN_STATES as readonly string[]).includes(record.state);
}

/**
 * Per-instance JSON records avoid read-modify-write races between Pi sessions.
 * Every writer owns a unique instance ID and replaces only its own file.
 */
export class SupervisorStore {
	constructor(readonly dir: string) {}

	newId(): string {
		let id = randomUUID();
		while (existsSync(join(this.dir, `${id}.json`))) id = randomUUID();
		return id;
	}

	write(instance: AgentStatus): void {
		if (!isAgentStatus(instance)) throw new Error("invalid agent instance record");
		const file = join(this.dir, `${instance.id}.json`);
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
		writeFileSync(tmp, JSON.stringify(instance, null, 2), "utf8");
		renameSync(tmp, file);
	}

	read(id: string): AgentStatus | undefined {
		if (!isSafeId(id)) return undefined;
		const file = join(this.dir, `${id}.json`);
		try {
			const value: unknown = JSON.parse(readFileSync(file, "utf8"));
			return isAgentStatus(value) && value.id === id ? value : undefined;
		} catch {
			return undefined;
		}
	}

	list(): AgentStatus[] {
		let names: string[];
		try {
			names = readdirSync(this.dir);
		} catch {
			return [];
		}
		const out: AgentStatus[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const instance = this.read(name.slice(0, -".json".length));
			if (instance) out.push(instance);
		}
		return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
	}

	delete(id: string): void {
		if (!isSafeId(id)) return;
		try {
			unlinkSync(join(this.dir, `${id}.json`));
		} catch {
			// Best-effort cleanup; a missing record is already in the desired state.
		}
	}
}
