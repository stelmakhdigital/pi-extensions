import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AgentRunState } from "./supervisor-store.ts";

export type RpcPromptDisposition = "started" | "queued" | "handled";

export interface RpcBackendOptions {
	cwd: string;
	sessionDir: string;
	env?: NodeJS.ProcessEnv;
	model?: string;
	sessionId?: string;
	requestTimeoutMs?: number;
}

export interface RpcBackendStatus {
	state: AgentRunState;
	lastEventAt?: string;
	lastSettledAt?: string;
	currentTool?: string;
	error?: string;
	queueLength: number;
	pid?: number;
	sessionFile?: string;
}

type RpcRecord = Record<string, any>;
type PendingRequest = { resolve: (value: any) => void; reject: (error: Error) => void };

/**
 * Persistent Pi RPC child. The backend owns the process and the strict JSONL
 * protocol; it does not load subagents/child.ts or use its auto-exit contract.
 */
export class RpcBackend {
	private proc?: ChildProcess;
	private readonly decoder = new StringDecoder("utf8");
	private rest = "";
	private sequence = 0;
	private readonly pending = new Map<string, PendingRequest>();
	private readonly listeners = new Set<(event: RpcRecord) => void>();
	private state: AgentRunState = "starting";
	private lastEventAt?: string;
	private lastSettledAt?: string;
	private currentTool?: string;
	private queueLength = 0;
	private errorMessage?: string;
	private sessionFile?: string;
	private pid?: number;
	private killed = false;
	private stderr = "";

	constructor(private readonly options: RpcBackendOptions) {}

	async start(): Promise<void> {
		if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) return;
		this.proc = undefined;
		this.rest = "";
		this.sessionFile = undefined;
		this.killed = false;
		this.state = "starting";
		this.errorMessage = undefined;
		mkdirSync(this.options.sessionDir, { recursive: true });
		const sessionId = this.options.sessionId ?? randomUUID();
		const args = ["--mode", "rpc", "--session-dir", this.options.sessionDir, "--session-id", sessionId];
		if (this.options.model) args.push("--model", this.options.model);
		const proc = spawn("pi", args, {
			cwd: this.options.cwd,
			env: this.options.env ?? process.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;
		this.pid = proc.pid;
		proc.stdout?.on("data", (chunk: Buffer) => this.push(chunk));
		proc.stderr?.on("data", (chunk: Buffer) => {
			this.stderr += chunk.toString();
			if (this.stderr.length > 20_000) this.stderr = this.stderr.slice(-20_000);
		});
		proc.on("error", (error) => this.onProcessError(error));
		proc.on("exit", (code, signal) => this.onExit(code, signal));
		try {
			await this.getState();
			this.discoverSessionFile(sessionId);
			if (this.state === "starting") this.state = "ready";
		} catch (error) {
			await this.kill();
			throw error;
		}
	}

	async prompt(text: string, behavior: "steer" | "followUp" = "followUp"): Promise<RpcPromptDisposition> {
		this.errorMessage = undefined;
		const data = await this.send({ type: "prompt", message: text, streamingBehavior: behavior }) as { disposition?: RpcPromptDisposition };
		const disposition = data?.disposition ?? "started";
		if (disposition === "started") this.state = "running";
		if (disposition === "queued") this.queueLength += 1;
		return disposition;
	}

	async abort(): Promise<void> {
		await this.send({ type: "abort" });
	}

	async getState(): Promise<RpcRecord> {
		const data = await this.send({ type: "get_state" }) as RpcRecord;
		if (typeof data?.sessionFile === "string") this.sessionFile = data.sessionFile;
		if (typeof data?.pendingMessageCount === "number") this.queueLength = data.pendingMessageCount;
		if (data?.isStreaming || data?.isCompacting) this.state = "running";
		else if (this.state === "starting") this.state = "ready";
		return data;
	}

	status(): RpcBackendStatus {
		return {
			state: this.state,
			lastEventAt: this.lastEventAt,
			lastSettledAt: this.lastSettledAt,
			currentTool: this.currentTool,
			error: this.errorMessage,
			queueLength: this.queueLength,
			pid: this.pid,
			sessionFile: this.sessionFile,
		};
	}

	onEvent(listener: (event: RpcRecord) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	getStderr(): string {
		return this.stderr;
	}

	async kill(): Promise<void> {
		const proc = this.proc;
		if (!proc) {
			this.state = "dead";
			return;
		}
		this.killed = true;
		if (proc.exitCode !== null || proc.signalCode !== null) {
			this.state = "dead";
			this.rejectPending(new Error("RPC agent process stopped"));
			this.proc = undefined;
			return;
		}
		await new Promise<void>((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				resolve();
			};
			proc.once("exit", done);
			try {
				proc.kill("SIGTERM");
			} catch {
				done();
			}
			const timer = setTimeout(() => {
				try {
					if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
				} catch {}
				done();
			}, 1000);
		});
		this.state = "dead";
		this.rejectPending(new Error("RPC agent process stopped"));
		this.proc = undefined;
	}

	private async send(record: RpcRecord): Promise<any> {
		const proc = this.proc;
		if (!proc?.stdin || proc.exitCode !== null || proc.signalCode !== null) throw new Error("RPC agent process is not running");
		const id = `cmd-${++this.sequence}`;
		return new Promise((resolve, reject) => {
			const timeoutMs = this.options.requestTimeoutMs ?? 10_000;
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`RPC ${record.type} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (value) => { clearTimeout(timer); resolve(value); },
				reject: (error) => { clearTimeout(timer); reject(error); },
			});
			proc.stdin!.write(`${JSON.stringify({ ...record, id })}\n`, (error) => {
				if (!error) return;
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error);
			});
		});
	}

	private push(chunk: Buffer): void {
		const lines = (this.rest + this.decoder.write(chunk)).split("\n");
		this.rest = lines.pop() ?? "";
		for (const line of lines) if (line.trim()) this.handleLine(line);
	}

	private handleLine(line: string): void {
		let record: RpcRecord;
		try {
			record = JSON.parse(line);
		} catch {
			return;
		}
		if (record.type === "response") {
			const pending = this.pending.get(record.id);
			if (!pending) return;
			this.pending.delete(record.id);
			if (record.success === false) {
				this.errorMessage = typeof record.error === "string" ? record.error : "RPC command failed";
				pending.reject(new Error(this.errorMessage));
			} else {
				pending.resolve(record.data);
			}
			return;
		}
		this.applyEvent(record);
	}

	private applyEvent(event: RpcRecord): void {
		this.lastEventAt = new Date().toISOString();
		switch (event.type) {
			case "agent_start":
			case "turn_start":
			case "message_update":
				this.state = "running";
				break;
			case "tool_execution_start":
				this.state = "running";
				this.currentTool = typeof event.toolName === "string" ? event.toolName : undefined;
				break;
			case "tool_execution_end":
				this.currentTool = undefined;
				break;
			case "agent_end":
				this.state = event.willRetry === true ? "running" : "waiting";
				break;
			case "agent_settled":
				this.state = "waiting";
				this.lastSettledAt = this.lastEventAt;
				break;
			case "queue_update":
				this.queueLength = (event.steering?.length ?? 0) + (event.followUp?.length ?? 0);
				break;
		}
		if (event.type === "message_end" && event.message?.stopReason === "error") {
			this.errorMessage = event.message.errorMessage || "agent turn failed";
			this.state = "error";
		}
		for (const listener of this.listeners) listener(event);
	}

	private onProcessError(error: Error): void {
		this.errorMessage = error.message;
		this.rejectPending(error);
	}

	private onExit(code: number | null, signal: NodeJS.Signals | null): void {
		this.state = "dead";
		if (!this.killed) this.errorMessage ||= `RPC agent exited (code ${code}, signal ${signal ?? "none"})`;
		this.rejectPending(new Error(this.errorMessage ?? "RPC agent exited"));
	}

	private rejectPending(error: Error): void {
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
	}

	private discoverSessionFile(sessionId: string): void {
		if (this.sessionFile) return;
		try {
			const files = readdirSync(this.options.sessionDir).filter((name) => name.endsWith(".jsonl")).sort();
			if (files.length) this.sessionFile = join(this.options.sessionDir, files[files.length - 1]);
		} catch {}
		this.sessionFile ??= join(this.options.sessionDir, `${sessionId}.jsonl`);
	}
}
