import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SupervisorStore, isAgentTransport } from "./supervisor-store.ts";
import { RpcBackend } from "./rpc-backend.ts";
import { spawnAgentInternal } from "./spawn.ts";
import { getBackend, getCtx, setCtx, setPi } from "./state.ts";
import { readExitSidecar } from "./completion.ts";
import type { MuxBackend, SurfaceRef } from "./types.ts";
import type { AgentHandle, AgentStatus, AgentTransport, AgentRunState } from "./supervisor-store.ts";

export type { AgentHandle, AgentStatus, AgentTransport, AgentRunState } from "./supervisor-store.ts";

export interface SpawnAgentOptions {
	id?: string;
	name: string;
	/** Prompt or one-shot task text. */
	task: string;
	transport: AgentTransport;
	cwd: string;
	model?: string;
	persistent?: boolean;
	worktree?: boolean;
	sessionDir?: string;
	pane?: string;
	childExtensions?: "none" | "all";
	taskId?: string;
	parentId?: string;
	role?: string;
}

export interface SubagentSupervisor {
	spawn(options: SpawnAgentOptions): Promise<AgentHandle>;
	status(id: string): Promise<AgentStatus | undefined>;
	list(taskId?: string): Promise<AgentStatus[]>;
	send(id: string, text: string, behavior?: "steer" | "followUp"): Promise<"started" | "queued" | "handled">;
	abort(id: string): Promise<void>;
	kill(id: string): Promise<void>;
	close(): Promise<void>;
}

function pidAlive(pid: number | undefined): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function validateSpawn(options: SpawnAgentOptions): void {
	if (!options || typeof options.name !== "string" || !options.name.trim()) throw new Error("agent name is required");
	if (typeof options.task !== "string") throw new Error("agent task must be a string");
	if (typeof options.cwd !== "string" || !options.cwd) throw new Error("agent cwd is required");
	if (!isAgentTransport(options.transport)) throw new Error(`unknown agent transport: ${String(options.transport)}`);
	if (options.transport === "headless" && options.persistent === true)
		throw new Error("headless is one-shot; use rpc or tmux for persistent agents");
}

export function setSubagentContext(pi: unknown, ctx: unknown): void {
	if (ctx) setCtx(ctx as ExtensionContext);
	if (pi) setPi(pi as ExtensionAPI);
}

/** Public supervisor facade for RPC, persistent tmux and one-shot headless agents. */
export function createSubagentSupervisor(options: {
	cwd: string;
	stateDir?: string;
	pi?: unknown;
	ctx?: unknown;
}): SubagentSupervisor {
	setSubagentContext(options.pi, options.ctx);
	if (!getCtx()) {
		const sessionDir = join(options.cwd, ".pi", "subagents", "sessions");
		setCtx({
			cwd: options.cwd,
			isProjectTrusted: () => false,
			sessionManager: {
				getSessionFile: () => join(sessionDir, "parent.jsonl"),
				getSessionDir: () => sessionDir,
				getSessionId: () => "commander",
				getBranch: () => [],
			},
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		} as unknown as ExtensionContext);
	}
	const store = new SupervisorStore(options.stateDir ?? join(options.cwd, ".pi", "subagents", "instances"));
	const rpcBackends = new Map<string, RpcBackend>();
	const surfaceBackends = new Map<string, { backend: MuxBackend; surface: SurfaceRef }>();
	const recovery = (async () => {
		for (const item of store.list()) {
			if (item.state === "done" || item.state === "dead" || rpcBackends.has(item.id) || surfaceBackends.has(item.id)) continue;
			if (item.transport === "tmux") {
				store.write({ ...item, state: "waiting", error: "supervisor restarted; explicit resume/status required" });
				continue;
			}
			const alive = pidAlive(item.pid);
			store.write({
				...item,
				state: alive ? "waiting" : "dead",
				error: alive ? "supervisor restarted; explicit resume required" : `${item.transport} process is not running`,
			});
		}
	})();
	const refresh = async (id: string): Promise<AgentStatus | undefined> => {
		const previous = store.read(id);
		if (!previous) return undefined;
		const surface = surfaceBackends.get(id);
		if (surface) {
			const sidecar = readExitSidecar(previous.sessionFile);
			if (sidecar) {
				const updated: AgentStatus = {
					...previous,
					state: sidecar.type === "done" ? "done" : sidecar.type === "error" ? "error" : "waiting",
					error: sidecar.type === "error" ? sidecar.errorMessage : sidecar.type === "ping" ? sidecar.message : undefined,
					lastEventAt: new Date().toISOString(),
				};
				store.write(updated);
				if (sidecar.type !== "ping") {
					await surface.backend.close(surface.surface).catch(() => {});
					surfaceBackends.delete(id);
				}
				return updated;
			}
			const alive = await surface.backend.isAlive(surface.surface).catch(() => false);
			if (!alive) {
				const updated: AgentStatus = { ...previous, state: "dead", error: "surface disappeared" };
				store.write(updated);
				surfaceBackends.delete(id);
				return updated;
			}
			if (previous.state === "starting") {
				const updated: AgentStatus = { ...previous, state: "ready" };
				store.write(updated);
				return updated;
			}
			return previous;
		}
		const backend = rpcBackends.get(id);
		if (!backend) return previous;
		const current = backend.status();
		const updated: AgentStatus = {
			...previous,
			state: current.state,
			lastEventAt: current.lastEventAt ?? previous.lastEventAt,
			lastSettledAt: current.lastSettledAt ?? previous.lastSettledAt,
			currentTool: current.currentTool,
			error: current.error ?? previous.error,
			queueLength: current.queueLength,
			pid: current.pid ?? previous.pid,
			sessionFile: current.sessionFile ?? previous.sessionFile,
		};
		store.write(updated);
		return updated;
	};
	return {
		async spawn(spawnOptions) {
			validateSpawn(spawnOptions);
			await recovery;
			if (spawnOptions.transport !== "rpc") {
				if (!options.pi) throw new Error("Pi API is required for tmux/headless agents");
				const outcome = await spawnAgentInternal({
					id: spawnOptions.id,
					name: spawnOptions.name,
					task: spawnOptions.task,
					transport: spawnOptions.transport,
					persistent: spawnOptions.persistent,
					childProtocol: spawnOptions.transport === "tmux" && spawnOptions.persistent !== false ? "none" : "subagents",
					childExtensions: spawnOptions.childExtensions ?? (spawnOptions.transport === "tmux" && spawnOptions.persistent !== false ? "all" : "none"),
					managed: spawnOptions.transport === "tmux",
					model: spawnOptions.model,
					cwd: spawnOptions.cwd,
					worktree: spawnOptions.worktree,
					pane: spawnOptions.pane,
				}, options.pi as ExtensionAPI);
				if (!outcome.ok) throw new Error(outcome.error);
				const backendId = outcome.transport === "headless" ? "headless" : "tmux";
				surfaceBackends.set(outcome.id, {
					backend: getBackend(backendId),
					surface: { kind: backendId === "headless" ? "process" : "pane", target: outcome.surface },
				});
				const handle: AgentHandle = {
					id: outcome.id,
					name: outcome.name,
					transport: spawnOptions.transport,
					taskId: spawnOptions.taskId,
					parentId: spawnOptions.parentId,
					role: spawnOptions.role,
					sessionFile: outcome.sessionFile,
					sessionDir: outcome.sessionDir ?? dirname(outcome.sessionFile),
					pid: outcome.pid,
					surface: outcome.surface,
					worktree: outcome.worktree,
					createdAt: new Date().toISOString(),
				};
				store.write({ ...handle, state: "starting" });
				return handle;
			}
			const id = spawnOptions.id ?? store.newId();
			const sessionDir = spawnOptions.sessionDir ?? join(options.cwd, ".pi", "subagents", "rpc", id, "sessions");
			const backend = new RpcBackend({
				cwd: spawnOptions.cwd,
				sessionDir,
				model: spawnOptions.model,
				env: { ...process.env, PI_CMDER_ROLE: "agent" },
			});
			rpcBackends.set(id, backend);
			try {
				await backend.start();
				if (spawnOptions.task) await backend.prompt(spawnOptions.task, "followUp");
				const current = backend.status();
				const handle: AgentHandle = {
					id,
					name: spawnOptions.name,
					transport: "rpc",
					taskId: spawnOptions.taskId,
					parentId: spawnOptions.parentId,
					role: spawnOptions.role,
					sessionFile: current.sessionFile ?? join(sessionDir, `${id}.jsonl`),
					sessionDir,
					pid: current.pid,
					surface: `rpc${current.pid ? ` pid=${current.pid}` : ""}`,
					createdAt: new Date().toISOString(),
				};
				store.write({
					...handle,
					state: current.state,
					lastEventAt: current.lastEventAt,
					lastSettledAt: current.lastSettledAt,
					currentTool: current.currentTool,
					error: current.error,
					queueLength: current.queueLength,
				});
				return handle;
			} catch (error) {
				await backend.kill().catch(() => {});
				rpcBackends.delete(id);
				store.delete(id);
				throw error;
			}
		},
		async status(id) {
			await recovery;
			return refresh(id);
		},
		async list(taskId) {
			await recovery;
			const all = await Promise.all(store.list().map((item) => refresh(item.id)));
			const present = all.filter((item): item is AgentStatus => item !== undefined);
			return taskId ? present.filter((item) => item.taskId === taskId) : present;
		},
		async send(id, text, behavior) {
			const surface = surfaceBackends.get(id);
			if (surface) {
				if (surface.backend.id === "headless") throw new Error("headless agents are one-shot; use rpc or tmux for follow-up messages");
				if (!surface.backend.sendText) throw new Error("tmux backend does not support sendText");
				await surface.backend.sendText(surface.surface, text);
				await refresh(id);
				return "started";
			}
			const backend = rpcBackends.get(id);
			if (!backend) throw new Error(`RPC backend for agent ${id} is not active`);
			const disposition = await backend.prompt(text, behavior);
			await refresh(id);
			return disposition;
		},
		async abort(id) {
			const backend = rpcBackends.get(id);
			if (backend) {
				await backend.abort();
				await refresh(id);
				return;
			}
			const surface = surfaceBackends.get(id);
			if (!surface) throw new Error(`agent ${id} is not active`);
			await surface.backend.sendEscape(surface.surface);
			await refresh(id);
		},
		async kill(id) {
			const backend = rpcBackends.get(id);
			if (backend) {
				await backend.kill();
				await refresh(id);
				rpcBackends.delete(id);
				return;
			}
			const surface = surfaceBackends.get(id);
			if (surface) {
				await surface.backend.close(surface.surface);
				surfaceBackends.delete(id);
			}
			const previous = store.read(id);
			if (previous) store.write({ ...previous, state: "dead", error: "killed by supervisor" });
		},
		async close() {
			await Promise.all([
				...[...rpcBackends.values()].map((backend) => backend.kill()),
				...[...surfaceBackends.values()].map(({ backend, surface }) => backend.close(surface)),
			]);
			rpcBackends.clear();
			surfaceBackends.clear();
		},
	};
}
