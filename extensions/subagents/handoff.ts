/**
 * TMUX handoff: pi запущен вне tmux — предложение перезапустить сессию внутри
 * tmux (config tmux.handoff: ask/auto/never).
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDisabled, persistHandoffPreference, type SubagentsConfig } from "./config.ts";
import { isYolo } from "../yolo-mode.ts";
import { getConfig } from "./state.ts";
import { quote } from "./util.ts";

const HANDOFF_GUARD_ENV = "PI_SUBAGENTS_TMUX_HANDOFF";

export { HANDOFF_GUARD_ENV };

function handoffPossible(ctx: ExtensionContext): boolean {
	return (
		!isDisabled(process.env) &&
		ctx.mode === "tui" &&
		!process.env.TMUX &&
		!process.env[HANDOFF_GUARD_ENV] &&
		(getConfig()?.tmux.handoff ?? "ask") !== "never"
	);
}

function runTmuxHandoffInner(ctx: ExtensionContext, config: SubagentsConfig): void {
	const sessionName = config.tmux.sessionName;
	// Prefer the explicit session file (deterministic continuation) over
	// "most recent session in cwd" — the latter can be a stale/foreign session.
	let sessionCommand = config.tmux.sessionCommand;
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (sessionFile && existsSync(sessionFile)) {
		sessionCommand = `pi --session ${quote(sessionFile)}`;
	}
	// tmux вызывается СИНХРОННО до shutdown pi: у detached spawn провал
	// new-session был невидим (child.on("error") глушён, sleep 0.3 до exec),
	// и пользователь терял сессию с обещанием «session continues».
	try {
		execFileSync("env", [`${HANDOFF_GUARD_ENV}=1`, "tmux", "new-session", "-d", "-A", "-s", sessionName, sessionCommand], { stdio: "inherit" });
	} catch (err) {
		ctx.ui.notify(`subagents: tmux handoff failed: ${(err as Error).message}`, "error");
		return;
	}
	ctx.ui.notify("Restarting pi inside tmux — the session continues...", "info");
	ctx.shutdown();
}

/** Seam для тестов: config передаётся явно, по умолчанию — живой configRef. */
export function runTmuxHandoff(ctx: ExtensionContext, config?: SubagentsConfig): void {
	const cfg = config ?? getConfig();
	if (!cfg) return;
	runTmuxHandoffInner(ctx, cfg);
}

export async function maybeHandoff(ctx: ExtensionContext): Promise<void> {
	// yolo: никто не ответит на вопрос «перезапустить ли pi в tmux» — не спрашиваем
	// и сами в tmux не переезжаем (см. extensions/yolo).
	if (isYolo()) return;
	if (!handoffPossible(ctx)) return;
	const config = getConfig()!;
	if (config.tmux.handoff === "auto") {
		runTmuxHandoff(ctx);
		return;
	}
	const choice = await ctx.ui.select(
		"Subagents: pi runs outside tmux",
		[
			`Restart pi inside tmux (session continues, attach: tmux a -t ${config.tmux.sessionName})`,
			"Not now",
			"Never ask again",
		],
	).catch(() => undefined);
	if (choice?.startsWith("Restart")) {
		runTmuxHandoff(ctx);
	} else if (choice?.startsWith("Never")) {
		if (persistHandoffPreference("never")) {
			ctx.ui.notify("subagents: tmux handoff disabled (tmux.handoff: never in ~/.pi/agent/subagents.json)", "info");
		}
	}
}

/**
 * Только выход из pi ("quit") имеет право закрыть панели субагентов. Reload и
 * замена сессии (new/resume/fork) роняли работающие прогоны: включение другого
 * расширения = /reload = убить все панели.
 */
export function closesSurfacesOnShutdown(reason: string | undefined): boolean {
	return reason === "quit";
}
