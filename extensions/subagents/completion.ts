/**
 * Завершение субагента: чтение сайдкара/снимков активности, сборка итога и
 * доставка результата в родительскую сессию (steer-сообщение).
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import type { ActivitySnapshot, ExitSidecar, ResultStatus, RunningSubagent, SubagentResultDetails } from "./types.ts";
import { readJson as readJsonSafe } from "../json-store.ts";
import { lastAssistantText, readChildUsage } from "./session.ts";
import { getConfig, getCtx, getPi, getBackend, running } from "./state.ts";
import { dropPaneRecord } from "./orphans.ts";
import { updateWidget } from "./render.ts";

/** Сообщение-результат, регистрируемое как customType в родительской сессии. */
export const RESULT_CUSTOM_TYPE = "subagents.result";

export function resultText(status: ResultStatus, name: string, summary?: string, ping?: { message: string }, errorMessage?: string, sessionFile?: string): string {
	if (status === "ping") {
		return `Sub-agent "${name}" needs help: ${ping?.message ?? ""}\nSession: ${sessionFile ?? "(unknown)"} — respond with resume_agent (sessionPath + message).`;
	}
	if (status === "error") {
		// хвостовая точка снята: шаблон ниже сам ставит разделитель, иначе карточка «FAILED: ...x..»
		const msg = (errorMessage ?? "unknown error").trim().replace(/\.+$/, "");
		return `Sub-agent "${name}" FAILED: ${msg}. Session: ${sessionFile ?? "(unknown)"}`;
	}
	if (!summary) {
		return `Sub-agent "${name}" finished, but did not write a final answer (empty summary). If an answer is needed — resume_agent (sessionPath + message asking for a final report).\nSession: ${sessionFile ?? "(unknown)"}`;
	}
	return `Sub-agent "${name}" finished (done).\nSummary:\n${summary}\nSession: ${sessionFile ?? "(unknown)"}`;
}

export function readSnapshot(file: string, childId: string): ActivitySnapshot | undefined {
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

export function readLinesSafe(file: string): string[] {
	try {
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8").split("\n");
	} catch {
		return [];
	}
}

/**
 * Result text of a completion: an explicit `agent_done({summary})` wins over
 * the last assistant message (the model sometimes ends with a tool call only
 * but still knows what it did — the summary argument is the reliable channel).
 */
export function pickSummary(sidecar: { summary?: string } | undefined, lines: string[]): string | undefined {
	const explicit = typeof sidecar?.summary === "string" ? sidecar.summary.trim() : "";
	return explicit || lastAssistantText(lines);
}

export async function finishSubagent(r: RunningSubagent, sidecar: ExitSidecar | { type: "error"; exitCode: number; errorMessage?: string }, via: "sidecar" | "crash" | "sentinel" | "killed" | "timeout"): Promise<void> {
	if (r.finished) return;
	r.finished = true;
	const config = getConfig();
	const backend = getBackend(r.backendId ?? "tmux");
	const status: ResultStatus = sidecar.type === "ping" ? "ping" : sidecar.type === "done" ? "done" : "error";

	// fork-дети: fallback-итог (lastAssistantText) только по СОБСТВЕННЫМ строкам —
	// начало fork-сессии это скопированный родительский диалог, его фразы не должны
	// становиться отчётом ребёнка (живой прогон: карточка показала служебную фразу
	// родителя вместо ответа fork-детя, вызвавшего agent_done без summary).
	const lines = readLinesSafe(r.sessionFile).slice(r.forkBase ?? 0);
	const summary = pickSummary(sidecar as { summary?: string }, lines);
	const errorMessage = sidecar.type === "error" ? sidecar.errorMessage : undefined;
	// Final usage read (from offset 0) — covers the last turn written between
	// the last watch tick and the exit sidecar.
	const usage = readChildUsage(r.sessionFile, 0).usage;

	let keepSurface = false;
	if (status === "error" && config?.cleanup.keepOnError) keepSurface = true;
	if (status !== "error" && config?.cleanup.killSurfaceOnExit === false) keepSurface = true;
	if (!keepSurface) {
		try {
			await backend.close(r.surface);
		} catch {}
		// close глотает любые ошибки («уже нет»), поэтому след снимаем только по факту
		// отсутствия панели: упавший kill-pane иначе оставил бы живую панель без следа.
		if (r.surface.kind === "pane" && !(await backend.isAlive(r.surface))) dropPaneRecord(r);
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
		...(r.worktree ? { worktree: r.worktree } : {}),
	};

	getCtx()?.ui.notify(
		status === "done" ? `subagents: ${r.name} finished${summary ? "" : " (no final answer)"}` : status === "ping" ? `subagents: ${r.name} pings the parent` : `subagents: ${r.name} failed`,
		status === "done" ? "info" : "warning",
	);

	// Steer the result into the parent session and wake the agent.
	// Доставка — последний необратимый шаг: запись убирается из running только
	// после неё, иначе бросок в sendMessage терял ребёнка и сайдкар навсегда
	// (вызывающий по catch откатывает finished и повторяет на следующем тике).
	getPi()?.sendMessage(
		{
			customType: RESULT_CUSTOM_TYPE,
			content: resultText(status, r.name, summary, details.ping, details.errorMessage, r.sessionFile),
			display: true,
			details,
		},
		{ triggerTurn: true, deliverAs: "steer" },
	);

	if (status !== "ping") pushRecent(details);

	running.delete(r.id);
	updateWidget();
}

/**
 * Реестр последних результатов для `/subagents list`: карточки тонут в
 * контексте/после смены сессии, список должен быть виден сразу.
 * globalThis — как с running: переживает /reload.
 */
const RECENT_KEY = Symbol.for("pi.subagents.recent");
export const recent: SubagentResultDetails[] =
	((globalThis as unknown as Record<symbol, SubagentResultDetails[] | undefined>)[RECENT_KEY] ??= []);

export const RECENT_CAP = 20;

export function pushRecent(d: SubagentResultDetails): void {
	recent.push(d);
	if (recent.length > RECENT_CAP) recent.splice(0, recent.length - RECENT_CAP);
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
