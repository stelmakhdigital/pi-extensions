/**
 * Запуск субагента: сборка launch-скрипта, создание tmux-поверхности, старт
 * дочернего pi. startWatch/updateWidget передаются через setSpawnHooks из
 * index.ts (там living-таймер и регистрация), чтобы не было цикла модулей.
 */
import { unlinkSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition, BackendId, MuxBackend, RunningSubagent, SessionMode, SurfaceRef } from "./types.ts";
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
import { artifactDir, getBackend, getConfig, getCtx, running, setConfig } from "./state.ts";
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
	transport?: "rpc" | "tmux" | "headless";
	persistent?: boolean;
	childProtocol?: "subagents" | "none";
	childExtensions?: "none" | "all";
	managed?: boolean;
	pane?: string;
	id?: string;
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
	/** Запустить ребёнка в отдельном git worktree (свежая ветка от HEAD):
	 *  параллельные имплементоры не трогают общее рабочее дерево. */
	worktree?: boolean;
}

export type SpawnOutcome =
	| { ok: true; id: string; name: string; sessionFile: string; surface: string; transport?: "rpc" | "tmux" | "headless"; sessionDir?: string; pid?: number; worktree?: { path: string; branch: string } }
	| { ok: false; error: string; code?: "disabled" | "backend" | "limit" | "unknown-agent" | "no-session" | "no-session-file" | "worktree" | "error" };

/**
 * Surface policy → backend for one spawn. `auto`: pane inside tmux, headless
 * outside (interactive children lose their pane — notify, but a headless ping
 * round-trip beats refusing the spawn). Strict policies never fall back.
 */
export function selectBackend(o: {
	surface: "auto" | "tmux" | "headless";
	interactive: boolean;
	inTmux: boolean;
}): { backendId: BackendId; warn?: string } {
	if (o.surface === "tmux") return { backendId: "tmux" };
	if (o.surface === "headless") {
		return o.interactive ? { backendId: "headless", warn: "interactive sub-agent without a pane (surface: headless): no stall/watch pane, use resume_agent to talk to it" } : { backendId: "headless" };
	}
	if (o.inTmux) return { backendId: "tmux" };
	return o.interactive
		? { backendId: "headless", warn: "interactive sub-agent outside tmux runs headless (no pane to type into); use resume_agent for follow-ups" }
		: { backendId: "headless" };
}

/** Pure worktree layout: sibling dir + unique branch, reviewable after the run. */
export function planWorktree(o: { repoRoot: string; slug: string; id: string }): { path: string; branch: string } {
	return {
		path: join(dirname(o.repoRoot), `${basename(o.repoRoot)}.worktrees`, `${o.slug}-${o.id}`),
		branch: `subagent/${o.slug}-${o.id}`,
	};
}

/** git runner seam (testing). */
export type GitRunner = (args: string[]) => void;

const defaultGitRunner: GitRunner = (args) => {
	execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"] });
};

/** Create the worktree (fresh branch from HEAD). Throws with git's message on failure. */
export function createWorktree(plan: { path: string; branch: string }, repoRoot: string, runner: GitRunner = defaultGitRunner): void {
	runner(["-C", repoRoot, "worktree", "add", "-b", plan.branch, plan.path, "HEAD"]);
}

/** Best-effort rollback of a worktree we just created (spawn failed afterwards). */
function removeWorktree(plan: { path: string; branch: string }, repoRoot: string): void {
	try {
		execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", plan.path], { stdio: "ignore" });
	} catch {}
	try {
		execFileSync("git", ["-C", repoRoot, "branch", "-D", plan.branch], { stdio: "ignore" });
	} catch {}
}

/** Repo root for a worktree spawn, or an error string for the spawn outcome. */
function resolveRepoRoot(cwd: string): { ok: true; root: string } | { ok: false; error: string } {
	try {
		const root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
		if (!root) return { ok: false, error: `git rev-parse --show-toplevel returned empty for ${cwd}` };
		return { ok: true, root };
	} catch (err) {
		return { ok: false, error: `worktree spawn needs a git repo (${cwd}): ${(err as Error).message.split("\n")[0]}` };
	}
}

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
	childProtocol?: "subagents" | "none";
	agentName?: string;
	childExtensions?: "none" | "all";
	/** Headless children watch this pid and exit when it dies (no pane to keep them);
	 *  tmux children intentionally survive a parent crash, so the var stays unset there. */
	parentPid?: number;
	/** Headless children have no TTY: run pi in explicit print mode (`--print`).
	 *  Without a flag pi falls back implicitly; the child contract (turn → sidecar → exit)
	 *  is exactly the print-mode contract. Panes keep the interactive TUI. */
	print?: boolean;
}): string {
	const { r, def, params, childCwd, model, systemPromptFile, childSessionFile, resumeMessage, autoExit } = opts;
	const skills = (params.skills ?? def?.skills ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);

	const parts: string[] = ["pi", "--session", childSessionFile];
	if (opts.childProtocol !== "none") parts.push("-e", CHILD_SCRIPT);
	if (opts.print) parts.push("--print");
	// Deterministic child environment: global extensions can block the child
	// (trust dialogs, interactive prompts) and are a recursion surface. Switch
	// to "all" via config child.extensions when the sub-agent needs them.
	if (opts.childExtensions !== "all") parts.push("--no-extensions");
	// Opt-in recursive spawning: the child loads the parent extension back and
	// keeps the spawning tools (guard env lets the extension register them).
	const spawning = opts.childProtocol !== "none" && def?.spawning === true;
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
		...(opts.childProtocol === "none" ? [] : [
			`PI_SUBAGENTS_CHILD_ID=${r.id}`,
			`PI_SUBAGENTS_ACTIVITY_FILE=${quote(r.activityFile)}`,
			`PI_SUBAGENTS_SESSION_FILE=${quote(r.sessionFile)}`,
			`PI_SUBAGENTS_AUTO_EXIT=${autoExit ? "1" : "0"}`,
		]),
		"PI_CMDER_ROLE=agent",
		...(opts.agentName ? [`PI_CMDER_AGENT=${quote(opts.agentName)}`] : []),
		...(opts.childProtocol === "none" ? [] : [
			...(opts.parentPid ? [`PI_SUBAGENTS_PARENT_PID=${opts.parentPid}`] : []),
			...(spawning ? ["PI_SUBAGENTS_SPAWNING=1"] : []),
			// print-ребёнок не должен звать ctx.shutdown(): в --print это abort-путь,
			// который сносит группу процессов до echo sentinel (child.ts читает флаг).
			...(opts.print ? ["PI_SUBAGENTS_PRINT=1"] : []),
		]),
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
	if (params.transport === "headless" && params.persistent === true)
		return { ok: false, error: "headless is one-shot; use rpc or tmux for persistent agents", code: "error" };
	if (params.transport === "rpc")
		return { ok: false, error: "RPC transport is handled by createSubagentSupervisor", code: "error" };
	const ctx = getCtx();
	if (!ctx) return { ok: false, error: "Subagents are not ready yet (session not started).", code: "error" };
	// Конфиг перечитывается на каждый спавн: watch-тик (единственный прежний
	// перечиток) крутится только при живых детях — правка subagents.json при
	// пустом проде не применялась никогда (проверено живьём: surface: headless
	// без активных детей молча оставался старым auto).
	const config = setConfigNow(loadConfig({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() }));

	if (isDisabledFlag(pi)) {
		return { ok: false, error: "Subagents are disabled (PI_SUBAGENTS_DISABLED=1 or --subagents-disabled).", code: "disabled" };
	}

	const def = params.agent ? resolveAgent(ctx.cwd, params.agent) : undefined;
	if (params.agent && !def) {
		const available = discoverAgents(ctx.cwd).map((d) => d.name).join(", ") || "(none)";
		return { ok: false, error: `Unknown agent "${params.agent}". Available: ${available}`, code: "unknown-agent" };
	}

	const autoExitEarly = params.transport === "headless" ? true : params.persistent === true ? false : def?.autoExit ?? true;
	const interactiveEarly = params.interactive ?? def?.interactive ?? !autoExitEarly;
	const surface = params.transport === "tmux" || params.transport === "headless" ? params.transport : config.surface;
	const sel = selectBackend({ surface, interactive: interactiveEarly, inTmux: !!process.env.TMUX });
	if (sel.warn) getCtx()?.ui.notify(`subagents: ${sel.warn}`, "warning");
	const backend = getBackend(sel.backendId);

	const probe = params.pane ? { ok: true } : await backend.probe();
	if (!probe.ok) {
		return {
			ok: false,
			error: `Subagents need pi to run inside tmux (${probe.detail ?? "tmux unavailable"}). Start pi with: tmux new -A -s ${quote(config.tmux.sessionName)} '${config.tmux.sessionCommand}', or set surface: "auto"/"headless".`,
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
			surface: sel.backendId === "headless" ? { kind: "process", target: "" } : { kind: "pane", target: "" },
			backendId: sel.backendId,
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
		if (params.managed !== false) {
			running.set(id, r);
			hooks.startWatch();
			hooks.updateWidget();
		}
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
					childProtocol: params.childProtocol,
					agentName: params.name,
					childExtensions: params.childExtensions ?? config.child?.extensions,
					parentPid: sel.backendId === "headless" ? process.pid : undefined,
					print: sel.backendId === "headless",
				}),
			{ backend, shellReadyMs: config.tmux.shellReadyMs, sourcePane: params.pane },
		);
	}

	const id = params.id ?? newId();
	const name = params.name?.trim() || def?.name || "subagent";
	let childCwd = resolveChildCwd(def, params.cwd, ctx.cwd);
	const mode: SessionMode = resolveSessionMode(def, params.fork);
	// Auto-exit is the default contract ("result is delivered automatically").
	// Interactive agents (auto-exit: false) rely on agent_done instead.
	const autoExit = params.transport === "headless" ? true : params.persistent === true ? false : def?.autoExit ?? true;
	const interactive = params.interactive ?? def?.interactive ?? !autoExit;

	// Worktree spawn: fresh branch + sibling worktree from the repo root, the
	// child works there and the tree stays reviewable after it exits.
	let worktree: { path: string; branch: string } | undefined;
	let worktreeRoot: string | undefined;
	if (params.worktree) {
		const root = resolveRepoRoot(childCwd);
		if (!root.ok) {
			running.delete(id);
			return { ok: false, error: root.error, code: "worktree" };
		}
		worktreeRoot = root.root;
		worktree = planWorktree({ repoRoot: root.root, slug: slugify(name), id });
		try {
			createWorktree(worktree, root.root);
		} catch (err) {
			return { ok: false, error: `Failed to create worktree: ${(err as Error).message.split("\n")[0]}`, code: "worktree" };
		}
		childCwd = worktree.path;
	}

	const branchEntries =
		mode === "fork" ? ((ctx.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>).filter((e) => e?.type !== "session")) : undefined;
	// Индекс первой СОБСТВЕННОЙ строки ребёнка в форк-сессии: шапка + скопированный
	// родительский диалог. Без него fallback-итог (lastAssistantText) на fork-детях
	// находил текст РОДИТЕЛЯ из скопированной истории (живой прогон: карточка
	// ребёнка показала мою служебную фразу).
	const forkBase = branchEntries ? 1 + branchEntries.length : 0;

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
		surface: sel.backendId === "headless" ? { kind: "process", target: "" } : { kind: "pane", target: "" },
		backendId: sel.backendId,
		sessionFile: session.file,
		activityFile: join(dir, `${slugify(name)}-${id}.activity.json`),
		launchScript: join(dir, `${slugify(name)}-${id}.launch.sh`),
		startTime: Date.now(),
		autoExit,
		interactive,
		phase: "starting",
		forkBase,
		stallPingSent: false,
		worktree,
		finished: false,
	};

	// Reserve the slot immediately (synchronously after the limit check) so that
	// concurrent spawn calls cannot all pass the check against a stale count.
	if (params.managed !== false) {
		running.set(id, r);
		hooks.startWatch();
		hooks.updateWidget();
	}

	return launchChild(
		r,
		() => {
			let systemPromptFile: string | undefined;
			const systemPrompt = params.childProtocol === "none"
				? (def?.body || params.systemPrompt)
				: [def?.body || params.systemPrompt, autoExit ? FINAL_REPORT_PROMPT : COMPLETION_PROTOCOL_PROMPT]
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
				childProtocol: params.childProtocol,
				agentName: params.name,
				childExtensions: params.childExtensions ?? config.child?.extensions,
				parentPid: sel.backendId === "headless" ? process.pid : undefined,
				print: sel.backendId === "headless",
			});
		},
		{ backend, unlinkOnSurfaceFail: session.file, shellReadyMs: config.tmux.shellReadyMs, sourcePane: params.pane, onRollback: worktree && worktreeRoot ? () => removeWorktree(worktree!, worktreeRoot!) : undefined },
	);
}

/**
 * Общий хвост spawn и resume: поверхность → след (pane-only) → скрипт → запуск,
 * с откатом при сбое. Бэкенд передаётся явно: у одного родителя могут жить и
 * панели, и headless-дети (surface: auto с примесью interactive/strict).
 */
async function launchChild(
	r: RunningSubagent,
	buildScript: () => string,
	opts: { backend: MuxBackend; unlinkOnSurfaceFail?: string; shellReadyMs: number; sourcePane?: string; onRollback?: () => void },
): Promise<SpawnOutcome> {
	const rollback = () => {
		running.delete(r.id);
		hooks.updateWidget();
		opts.onRollback?.();
	};
	let surface;
	try {
		surface = await opts.backend.createSurface({ name: r.name, sourcePane: opts.sourcePane });
	} catch (err) {
		rollback();
		if (opts.unlinkOnSurfaceFail) {
			try {
				unlinkSync(opts.unlinkOnSurfaceFail);
			} catch {}
		}
		return { ok: false, error: `Failed to create surface: ${(err as Error).message}`, code: "backend" };
	}
	r.surface = surface;
	// Pane-след нужен только уборщику сирот; headless-ребёнок — наш собственный
	// процесс, его следы — мусор. Панель есть, pi ещё может не подняться —
	// след обязан существовать уже сейчас.
	if (surface.kind === "pane") writePaneRecord(r, surface.target);

	writeFileSync(r.launchScript, buildScript(), "utf8");

	try {
		// Smart shell-ready: pane-only (headless не shell, spawn прямой).
		if (surface.kind === "pane") await waitForShellReady(opts.backend, surface, opts.shellReadyMs);
		await opts.backend.sendCommand(surface, r.launchScript);
	} catch (err) {
		rollback();
		try {
			await opts.backend.close(surface);
		} catch {}
		if (surface.kind === "pane" && !(await opts.backend.isAlive(surface))) dropPaneRecord(r);
		return { ok: false, error: `Failed to launch sub-agent: ${(err as Error).message}`, code: "error" };
	}

	return {
		ok: true,
		id: r.id,
		name: r.name,
		sessionFile: r.sessionFile,
		surface: surface.target,
		transport: r.backendId === "headless" ? "headless" : "tmux",
		sessionDir: dirname(r.sessionFile),
		...(r.backendId === "headless" && /^\d+$/.test(surface.target) ? { pid: Number(surface.target) } : {}),
		...(r.worktree ? { worktree: r.worktree } : {}),
	};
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
