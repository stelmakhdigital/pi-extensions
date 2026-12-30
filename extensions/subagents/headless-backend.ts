/**
 * Headless backend for subagent surfaces: the child pi runs as a detached
 * child process (`bash launch.sh` with stdio into a log file), no terminal
 * surface. Lifecycle is a plain pid — no panes, no send-keys, no capture-pane.
 *
 * The completion protocol (activity snapshots + `.exit` sidecar from child.ts)
 * is shared with tmux; the terminal sentinel stays in the log as a crash
 * fallback and is read from the log tail by the parent's watch loop.
 */
import { closeSync, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { MuxBackend, PaneInfo, SurfaceRef } from "./types.ts";

export type SpawnFn = (cmd: string, args: string[], opts: { detached: boolean; stdio: ["ignore", number, number] }) => Pick<ChildProcess, "pid" | "unref" | "on">;
export type KillFn = (pid: number, sig: NodeJS.Signals | 0) => void;

export interface HeadlessBackendOptions {
	spawnFn?: SpawnFn;
	killFn?: KillFn;
	/** Log path builder (testing). Defaults to `<scriptPath>.log`. */
	logPath?: (scriptPath: string) => string;
}

/** Log file next to the launch script (stays in the session artifacts dir). */
export function defaultLogPath(scriptPath: string): string {
	return `${scriptPath}.log`;
}

/**
 * sendCommand records surface target → log path so captureTail (which only
 * receives a SurfaceRef) can find the log. Lives on globalThis for /reload
 * survival, same trick as the running map.
 */
const LOG_KEY = Symbol.for("pi.subagents.headlessLogs");
const LOG_BY_TARGET: Map<string, string> =
	((globalThis as unknown as Record<symbol, Map<string, string> | undefined>)[LOG_KEY] ??= new Map<string, string>());

/** Signal 0 liveness: EPERM = foreign pid, but alive (same contract as orphans.pidAlive). */
function pidAlive(pid: number, kill: KillFn): boolean {
	try {
		kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Last `lines` lines of a file (64KB tail window, no full read of big logs). */
export function tailFile(file: string, lines: number): string {
	if (!file) return "";
	try {
		const fd = openSync(file, "r");
		try {
			const size = fstatSync(fd).size;
			const len = Math.min(size, 64 * 1024);
			const buf = Buffer.alloc(len);
			const read = len > 0 ? readSync(fd, buf, 0, len, size - len) : 0;
			let out = buf.toString("utf8", 0, read).split("\n");
			if (out[out.length - 1] === "") out.pop(); // trailing newline, not an empty last line
			return out.slice(Math.max(0, out.length - lines)).join("\n");
		} finally {
			closeSync(fd);
		}
	} catch {
		return "";
	}
}

export function createHeadlessBackend(options: HeadlessBackendOptions = {}): MuxBackend {
	const spawnFn: SpawnFn = options.spawnFn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts));
	const kill: KillFn = options.killFn ?? ((pid, sig) => process.kill(pid, sig));
	const logPath = options.logPath ?? defaultLogPath;

	function pidOf(surface: SurfaceRef): number {
		const pid = Number(surface.target);
		if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Invalid headless surface target: "${surface.target}"`);
		return pid;
	}

	function signalGroup(surface: SurfaceRef, sig: NodeJS.Signals): void {
		const pid = pidOf(surface);
		// detached:true makes the bash launcher a group leader: signal the whole
		// group so the child pi (bash's child) is reached too.
		try {
			kill(-pid, sig);
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code === "ESRCH") kill(pid, sig); // group already gone: aim at the pid
			else throw e;
		}
	}

	return {
		id: "headless",

		async probe() {
			return { ok: true };
		},

		async createSurface(_opts: { name: string }): Promise<SurfaceRef> {
			// The pid only exists after sendCommand (the launch script is written
			// between the two calls); the surface object is mutated in place.
			return { kind: "process", target: "" };
		},

		async sendCommand(surface, scriptPath) {
			const log = logPath(scriptPath);
			const fd = openSync(log, "a");
			let child;
			try {
				child = spawnFn("bash", [scriptPath], { detached: true, stdio: ["ignore", fd, fd] });
			} finally {
				// The child inherited the fd on spawn; our copy is no longer needed.
				try { closeSync(fd); } catch {}
			}
			surface.target = String(child.pid);
			LOG_BY_TARGET.set(surface.target, log);
			child.unref();
			child.on("error", (err: Error) => {
				// Spawn failures after the synchronous return (rare): leave a trace
				// in the log; the watch loop's crash path closes the book.
				try {
					const lfd = openSync(log, "a");
					writeSync(lfd, `subagent spawn error: ${err?.message ?? err}\n`);
					closeSync(lfd);
				} catch {}
			});
		},

		async sendText() {
			throw new Error("headless agents are one-shot; follow-up messages require rpc or tmux");
		},

		async sendEscape(surface) {
			signalGroup(surface, "SIGINT");
		},

		async isAlive(surface) {
			try {
				return pidAlive(pidOf(surface), kill);
			} catch {
				return false;
			}
		},

		async captureTail(surface, lines = 10) {
			return tailFile(LOG_BY_TARGET.get(surface.target) ?? "", lines);
		},

		async close(surface) {
			try {
				signalGroup(surface, "SIGTERM");
			} catch {
				// Already gone.
			}
		},

		async batchStatus(surfaces) {
			const result = new Map<string, boolean>();
			for (const s of surfaces) {
				let alive = false;
				try {
					alive = pidAlive(pidOf(s), kill);
				} catch {
					alive = false;
				}
				result.set(s.target, alive);
			}
			return result;
		},

		async listPanes(): Promise<Map<string, PaneInfo>> {
			// No panes in headless; the orphan sweeper is tmux-only.
			return new Map();
		},
	};
}
