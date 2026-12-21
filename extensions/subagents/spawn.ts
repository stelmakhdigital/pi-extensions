/**
 * Запуск субагента: сборка launch-скрипта, создание tmux-поверхности, старт
 * дочернего pi. startWatch/updateWidget передаются через setSpawnHooks из
 * index.ts (там living-таймер и регистрация), чтобы не было цикла модулей.
 */
import { unlinkSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition, MuxBackend, RunningSubagent, SessionMode, SurfaceRef } from "./types.ts";
import { isDisabled, loadConfig } from "./config.ts";
import {
	PARENT_TOOLS,
	buildChildToolAllowlist,
	discoverAgents,
	resolveAgent,
	resolveChildCwd,
	resolveSessionMode,
} from "./agents.ts";
import { createChildSession, sessionsRootFor } from "./session.ts";
import { findStaleResumedEntry, readLinesSafe } from "./completion.ts";
import { artifactDir, ensureBackend, getConfig, getCtx, running, setConfig } from "./state.ts";
import { COMPLETION_PROTOCOL_PROMPT, FINAL_REPORT_PROMPT } from "./prompts.ts";
import { dropPaneRecord, writePaneRecord } from "./orphans.ts";
import { newId, quote, slugify, basenameSafe } from "./util.ts";

const CHILD_SCRIPT = fileURLToPath(new URL("./child.ts", import.meta.url));
const PARENT_SCRIPT = fileURLToPath(new URL("./index.ts", import.meta.url));

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface SpawnHooks {
	startWatch: () => void;
	updateWidget: () => void;
}

let hooks: SpawnHooks = { startWatch: () => {}, updateWidget: () => {} };
export function setSpawnHooks(h: SpawnHooks): void {
	hooks = h;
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
	/** Докачка существующей сессии вместо новой: общий путь спавна (checks,
	 *  surface, след, лаунчер) с resume-спецификой (cwd из заголовка, stale-запись). */
	resume?: { sessionPath: string; message?: string; autoExit?: boolean };
}

export type SpawnOutcome =
	| { ok: true; id: string; name: string; sessionFile: string; surface: string }
	| { ok: false; error: string; code?: "disabled" | "backend" | "limit" | "unknown-agent" | "no-session" | "no-session-file" | "error" };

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
	const ctx = getCtx();
	if (!ctx) return { ok: false, error: "Subagents are not ready yet (session not started).", code: "error" };
	const config = getConfig() ?? setConfigNow(loadConfig({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() }));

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
	if (!parentSessionFile && !params.resume) {
		return { ok: false, error: "No parent session file available.", code: "no-session" };
	}

	if (params.resume) {
		const rp = params.resume;
		if (!existsSync(rp.sessionPath)) {
			return { ok: false, error: `Session file not found: ${rp.sessionPath}`, code: "no-session-file" };
		}
		const plan = resumePlan(rp, ctx.cwd);
		const id = newId();
		const dir = artifactDir() ?? join(ctx.sessionManager.getSessionDir(), "artifacts");
		mkdirSync(dir, { recursive: true });
		const r: RunningSubagent = {
			id,
			name: plan.displayName,
			task: rp.message ?? "(resumed session)",
			surface: { kind: "pane", target: "" },
			sessionFile: rp.sessionPath,
			activityFile: join(dir, `resume-${id}.activity.json`),
			launchScript: join(dir, `resume-${id}.launch.sh`),
			startTime: Date.now(),
			autoExit: plan.autoExit,
			interactive: plan.interactive,
			phase: "starting",
			stallPingSent: false,
			finished: false,
		};
		// Заменяем старую незавершённую запись той же sessionFile (например прерванный
		// интерактивный оригинал): `.exit`-сайдкар делится на sessionFile и первым
		// читателем consumes — финальная гонка не должна достаться старой записи.
		// Её панель намеренно остаётся жив (возможно, полезная интерактивная панель).
		const stale = findStaleResumedEntry(running.values(), rp.sessionPath, id);
		if (stale) {
			running.delete(stale.id);
			hooks.updateWidget();
		}
		running.set(id, r);
		hooks.startWatch();
		hooks.updateWidget();
		return launchChild(
			r,
			() =>
				buildLaunchScript({
					r,
					def: undefined,
					params: { task: rp.message ?? "" },
					childCwd: plan.childCwd,
					model: undefined,
					childSessionFile: rp.sessionPath,
					resumeMessage: rp.message,
					autoExit: r.autoExit,
					childExtensions: config.child?.extensions,
				}),
			{ shellReadyMs: config.tmux.shellReadyMs },
		);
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
	hooks.startWatch();
	hooks.updateWidget();

	return launchChild(
		r,
		() => {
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
			return buildLaunchScript({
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
		},
		{ unlinkOnSurfaceFail: session.file, shellReadyMs: config.tmux.shellReadyMs },
	);
}

/**
 * Общий хвост spawn и resume: панель → след → скрипт → запуск, с откатом при
 * сбое. Раньше хвост был продублирован в resume_agent и разъезжался с каждым
 * изменением spawn (след, откат, квестия).
 */
async function launchChild(
	r: RunningSubagent,
	buildScript: () => string,
	opts: { unlinkOnSurfaceFail?: string; shellReadyMs: number },
): Promise<SpawnOutcome> {
	let surface;
	try {
		surface = await ensureBackend().createSurface({ name: r.name });
	} catch (err) {
		running.delete(r.id);
		hooks.updateWidget();
		if (opts.unlinkOnSurfaceFail) {
			try {
				unlinkSync(opts.unlinkOnSurfaceFail);
			} catch {}
		}
		return { ok: false, error: `Failed to create tmux surface: ${(err as Error).message}`, code: "backend" };
	}
	r.surface = surface;
	// Панель есть, pi ещё может не подняться — след обязан существовать уже сейчас.
	writePaneRecord(r, surface.target);

	writeFileSync(r.launchScript, buildScript(), "utf8");

	try {
		// Smart shell-ready: wait for a prompt marker (max shellReadyMs), then send.
		await waitForShellReady(ensureBackend(), surface, opts.shellReadyMs);
		await ensureBackend().sendCommand(surface, r.launchScript);
	} catch (err) {
		running.delete(r.id);
		hooks.updateWidget();
		try {
			await ensureBackend().close(surface);
		} catch {}
		if (!(await ensureBackend().isAlive(surface))) dropPaneRecord(r);
		return { ok: false, error: `Failed to launch sub-agent: ${(err as Error).message}`, code: "error" };
	}

	return { ok: true, id: r.id, name: r.name, sessionFile: r.sessionFile, surface: surface.target };
}

/** План resume: cwd из заголовка сессии (если жив), имя и режим auto-exit. */
export function resumePlan(
	rp: { sessionPath: string; autoExit?: boolean },
	fallbackCwd: string,
	name?: string,
): { childCwd: string; displayName: string; autoExit: boolean; interactive: boolean } {
	let childCwd = fallbackCwd;
	try {
		const header = JSON.parse(readLinesSafe(rp.sessionPath)[0] ?? "");
		if (typeof header?.cwd === "string" && existsSync(header.cwd)) childCwd = header.cwd;
	} catch {}
	const displayName = name?.trim() || `Resume ${basenameSafe(rp.sessionPath)}`;
	const autoExit = rp.autoExit ?? true;
	return { childCwd, displayName, autoExit, interactive: autoExit === false };
}

/** configRef lazy-init как в оригинале: `configRef ?? (configRef = loadConfig(...))`. */
function setConfigNow(config: ReturnType<typeof loadConfig>): ReturnType<typeof loadConfig> {
	setConfig(config);
	return config;
}
