/**
 * Child extension: loaded into subagent sessions via `pi -e child.ts`.
 *
 * Responsibilities:
 * - activity snapshots (throttled JSON next to the parent's artifact dir) so
 *   the parent can classify starting/active/waiting/stalled;
 * - `agent_done` tool: explicit completion (autonomous agents);
 * - `agent_ping` tool: ask the parent for help (session exits, parent resumes);
 * - auto-exit: when the agent definition sets auto-exit, the session closes
 *   itself after a completed turn — any manual input disables auto-exit.
 *
 * Child mode is detected via PI_SUBAGENTS_CHILD_ID; outside of it the module
 * registers nothing (defense in depth: the package never loads this file).
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { writeJson } from "../json-store.ts";
import { contentHasText } from "./session.ts";

const CHILD_ID = process.env.PI_SUBAGENTS_CHILD_ID ?? "";
const ACTIVITY_FILE = process.env.PI_SUBAGENTS_ACTIVITY_FILE ?? "";
const AUTO_EXIT = process.env.PI_SUBAGENTS_AUTO_EXIT === "1";
// Headless children only: the parent pid — no pane to survive in, so a dead
// parent means nobody will ever read our sidecar; exit instead of burning tokens.
const PARENT_PID = Number(process.env.PI_SUBAGENTS_PARENT_PID ?? "") || 0;
// print-режим (headless-дети): ctx.shutdown() внутри `pi --print` идёт по abort-
// пути — pi сносит собственную группу процессов, родительский bash не доходит
// до echo sentinel, лог кончается «Request aborted». В конце хода pi выходит
// сам, поэтому в print-режиме shutdown не зовём; в инструментах — process.exit.
const PRINT_MODE = process.env.PI_SUBAGENTS_PRINT === "1";
const SNAPSHOT_THROTTLE_MS = 500;

function sessionFile(ctx: ExtensionContext): string | undefined {
	return process.env.PI_SUBAGENTS_SESSION_FILE ?? ctx.sessionManager.getSessionFile() ?? undefined;
}

function writeSidecar(ctx: ExtensionContext, payload: Record<string, unknown>): void {
	const file = sessionFile(ctx);
	if (!file) return;
	const exitFile = `${file}.exit`;
	try {
		// tmp + rename: родитель опрашивает этот файл каждый тик и сносит его после
		// первой осмысленной записи, поэтому полурезанный JSON терял завершение субагента.
		writeJson(exitFile, payload);
	} catch {
		// Parent falls back to the terminal sentinel.
	}
}

function summarizeLastAssistantError(messages: Array<Record<string, any>>): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg?.role !== "assistant") continue;
		if (msg.stopReason === "error") {
			return typeof msg.errorMessage === "string" && msg.errorMessage.trim() !== ""
				? msg.errorMessage
				: "Sub-agent turn ended with an error (provider/stop reason).";
		}
		return undefined;
	}
	return undefined;
}

/** True when the last assistant message in `messages` carries a non-empty text block. */
export function lastAssistantHasText(messages: Array<Record<string, any>>): boolean {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg?.role !== "assistant") continue;
		return contentHasText(msg.content);
	}
	return false;
}

/** Temporary integration debug: append handled event names to a file. */
const DEBUG_LOG = process.env.PI_SUBAGENTS_DEBUG_LOG ?? "";
function dbg(label: string, extra = ""): void {
	if (!DEBUG_LOG) return;
	try {
		writeFileSync(DEBUG_LOG, `${new Date().toISOString()} ${label} ${extra}\n`, { flag: "a" });
	} catch {}
}

export default function subagentsChild(pi: ExtensionAPI): void {
	if (!CHILD_ID) return;

	let autoExitEnabled = AUTO_EXIT;
	let sawAgentStart = false;
	let noAnswerPingSent = false; // at most one "finished without an answer" ping per process
	let sidecarWritten = false; // agent_done/agent_ping already wrote the sidecar
	let seq = 0;
	let lastWrite = 0;

	const state = {
		agentActive: false,
		turnActive: false,
		providerActive: false,
		toolActive: false,
		toolName: undefined as string | undefined,
	};

	function writeSnapshot(force = false): void {
		if (!ACTIVITY_FILE) return;
		checkParentAlive();
		const now = Date.now();
		if (!force && now - lastWrite < SNAPSHOT_THROTTLE_MS) return;
		lastWrite = now;
		seq += 1;
		const payload = JSON.stringify({
			v: 1,
			childId: CHILD_ID,
			seq,
			ts: now,
			agentActive: state.agentActive,
			turnActive: state.turnActive,
			providerActive: state.providerActive,
			toolActive: state.toolActive,
			...(state.toolName ? { toolName: state.toolName } : {}),
		});
		try {
			mkdirSync(dirname(ACTIVITY_FILE), { recursive: true });
			const tmp = `${ACTIVITY_FILE}.tmp`;
			writeFileSync(tmp, payload, "utf8");
			renameSync(tmp, ACTIVITY_FILE);
		} catch {
			// Snapshots are best-effort; the parent watchdog copes.
		}
	}

	function lastAssistantStopReason(messages: Array<Record<string, any>>): string | undefined {
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messages[i]?.role === "assistant") return messages[i].stopReason;
		}
		return undefined;
	}

	let parentGone = false;
	function checkParentAlive(): void {
		if (!PARENT_PID || parentGone) return;
		try {
			process.kill(PARENT_PID, 0);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "EPERM") return; // foreign but alive
			parentGone = true;
			// Parent is gone: close quietly (sidecar would go unread anyway).
			try {
				process.exit(0);
			} catch {}
		}
	}

	pi.on("session_start", () => {
		writeSnapshot(true);
	});

	pi.on("input", () => {
		// Manual input after the agent started: the user takes over — auto-exit
		// is disabled for good. The initial task prompt also arrives as input
		// before agent_start and must NOT disable auto-exit.
		if (sawAgentStart) autoExitEnabled = false;
	});

	pi.on("before_agent_start", () => {
		state.agentActive = true;
		writeSnapshot();
	});

	pi.on("agent_start", () => {
		sawAgentStart = true;
		state.agentActive = true;
		writeSnapshot();
	});

	pi.on("agent_end", (_event, ctx) => {
		state.agentActive = false;
		// Interrupted turns never fire after_provider_response/tool_execution_end —
		// clear everything, else the snapshot sticks "busy" forever and the
		// watchdog calls a waiting child stalled.
		state.turnActive = false;
		state.providerActive = false;
		state.toolActive = false;
		state.toolName = undefined;
		const messages = (_event as any).messages ?? [];
		const stopReason = lastAssistantStopReason(messages);
		writeSnapshot(true);
		dbg("agent_end", `autoExitEnabled=${autoExitEnabled} stopReason=${stopReason} messages=${messages.length}`);

		if (!autoExitEnabled) return;
		if (sidecarWritten) return; // explicit agent_done/agent_ping owns the outcome
		if (stopReason === "aborted") return; // User interrupted: stay open.

		const errorMessage = stopReason === "error" ? summarizeLastAssistantError(messages) : undefined;
		if (errorMessage) {
			writeSidecar(ctx, { type: "error", exitCode: 1, errorMessage });
			if (!PRINT_MODE) ctx.shutdown();
			return;
		}

		// "Finished without an answer" detector: an autonomous agent whose final
		// turn produced no assistant text would otherwise close with an empty
		// result card. Ping the parent once instead (it resumes with "write the
		// report"). An explicit agent_done is NOT pinged — that is deliberate.
		if (stopReason === "stop" && !lastAssistantHasText(messages) && !noAnswerPingSent) {
			noAnswerPingSent = true;
			writeSidecar(ctx, {
				type: "ping",
				exitCode: 0,
				message:
					"The agent's final turn ended without a text answer (its last assistant message has no text). " +
					"Resume this session with resume_agent and ask it to write a final report for the task; " +
					"if the task was actually completed, ask only for the report.",
			});
			dbg("agent_end:no-answer", "ping sidecar written");
			if (!PRINT_MODE) ctx.shutdown();
			return;
		}

		writeSidecar(ctx, { type: "done", exitCode: 0 });
		dbg("agent_end:auto-exit", "sidecar written");
		if (!PRINT_MODE) ctx.shutdown();
	});

	pi.on("turn_start", () => {
		state.turnActive = true;
		writeSnapshot();
	});

	pi.on("turn_end", () => {
		state.turnActive = false;
		writeSnapshot();
	});

	pi.on("before_provider_request", () => {
		state.providerActive = true;
		writeSnapshot();
	});

	pi.on("after_provider_response", () => {
		state.providerActive = false;
		writeSnapshot();
	});

	pi.on("message_update", () => {
		writeSnapshot();
	});

	pi.on("tool_execution_start", (event) => {
		state.toolActive = true;
		state.toolName = (event as any).toolName;
		writeSnapshot();
	});

	pi.on("tool_execution_update", () => {
		writeSnapshot();
	});

	pi.on("tool_result", (event) => {
		state.toolName = (event as any).toolName;
		writeSnapshot();
	});

	pi.on("tool_execution_end", () => {
		state.toolActive = false;
		state.toolName = undefined;
		writeSnapshot();
	});

	pi.on("session_shutdown", () => {
		writeSnapshot(true);
	});

	pi.registerTool({
		name: "agent_done",
		label: "agent_done",
		description:
			"Mark this sub-agent task as complete. The session exits immediately and the parent receives your result. Prefer passing `summary` (what was done, what was verified, what was left): it is delivered verbatim and beats your last assistant message. Without it the parent falls back to your last text message.",
		parameters: Type.Object({
			summary: Type.Optional(Type.String({ description: "Final report for the parent agent (done / verified / left)." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			sidecarWritten = true;
			writeSidecar(ctx, { type: "done", exitCode: 0, ...(params.summary ? { summary: String(params.summary) } : {}) });
			if (PRINT_MODE) process.exit(0);
			else ctx.shutdown();
			return { content: [{ type: "text", text: "Marked done; session is closing." }], details: { status: "done" } };
		},
	});

	pi.registerTool({
		name: "agent_ping",
		label: "agent_ping",
		description:
			"Ask the parent agent for help. The session exits; the parent is notified with your message and can resume this session with guidance (resume_agent). Use only when blocked on a decision or missing information.",
		parameters: Type.Object({
			message: Type.String({ description: "What you need help with (decision, missing info, conflict)." }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			sidecarWritten = true;
			writeSidecar(ctx, { type: "ping", exitCode: 0, message: params.message });
			if (PRINT_MODE) process.exit(0);
			else ctx.shutdown();
			return { content: [{ type: "text", text: "Ping sent to the parent; session is closing." }], details: { status: "ping" } };
		},
	});
}
