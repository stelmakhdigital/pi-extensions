/**
 * Чистые политики watchdog (без fs/tmux/состояния): фазы, повторные пинги
 * простоя, gate для проверки сентинела. Индексируются watch-циклом из index.ts.
 */
import type { RunningSubagent } from "./types.ts";

export function classifyPhase(r: RunningSubagent, now: number, staleMs: number): RunningSubagent["phase"] {
	const snap = r.lastSnapshot;
	if (!snap) return "starting";
	const age = now - snap.ts;
	const wasBusy = snap.agentActive || snap.turnActive || snap.providerActive || snap.toolActive;
	if (age > staleMs) {
		// A stale snapshot is only alarming if the child was mid-work;
		// an idle "waiting" child legitimately produces no events.
		return wasBusy ? "stalled" : "waiting";
	}
	return wasBusy ? "active" : "waiting";
}

/**
 * Stall notification policy: "first" (never notified yet), "reping" (stall
 * persists and the reping interval elapsed), "none".
 */
export function nextStallAction(
	r: { stallPingSent: boolean; lastStallPingTs?: number },
	now: number,
	config: { watchdog: { stallRepingTicks?: number }; watch: { intervalMs: number } },
): "first" | "reping" | "none" {
	if (!r.stallPingSent) return "first";
	const repingTicks = config.watchdog.stallRepingTicks ?? 0;
	if (repingTicks <= 0) return "none";
	// lastStallPingTs missing (legacy/edge): treat the stall as long enough for a reping.
	if (now - (r.lastStallPingTs ?? 0) >= repingTicks * config.watch.intervalMs) return "reping";
	return "none";
}

/**
 * maxRuntimeMs escalation policy: none → escape (once) → kill (after grace).
 * The caller performs the actions; this decides only.
 */
export function nextTimeoutAction(
	r: { startTime: number; timeoutEscalatedTs?: number },
	now: number,
	maxRuntimeMs: number,
	killGraceMs: number,
): "none" | "escape" | "kill" {
	if (maxRuntimeMs <= 0) return "none";
	if (r.timeoutEscalatedTs) return now - r.timeoutEscalatedTs >= killGraceMs ? "kill" : "none";
	return now - r.startTime >= maxRuntimeMs ? "escape" : "none";
}

/** Grace between the timeout Escape and the hard kill. */
export const TIMEOUT_KILL_GRACE_MS = 15_000;

/**
 * Sentinel crash-fallback gate: fire when the snapshot is stale for >2×staleMs, or when
 * the child never wrote an activity snapshot (died before the first one, e.g. `pi`
 * crashed at startup) — the latter only after the startTime gate (staleMs) so we don't
 * capture-pane on freshly spawned children.
 */
export function shouldCheckSentinel(
	r: { lastSnapshot?: { ts: number }; startTime: number },
	now: number,
	config: { watchdog: { snapshotStaleMs: number } },
): boolean {
	if (!r.lastSnapshot) return now - r.startTime > config.watchdog.snapshotStaleMs;
	return now - r.lastSnapshot.ts > config.watchdog.snapshotStaleMs * 2;
}
