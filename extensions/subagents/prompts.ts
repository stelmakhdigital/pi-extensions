/**
 * Промпт-константы родительской стороны subagents.
 */

export const EXIT_SENTINEL_RE = /__SUBAGENT_EXIT_(\d+)/;

/**
 * Completion protocol appended to non-auto-exit (interactive) children: they
 * close only via agent_done/agent_ping, and nothing else tells the model to
 * call it — without this prompt the parent waits forever after a finished
 * turn (idle snapshot is "waiting", not "stalled").
 */
export const COMPLETION_PROTOCOL_PROMPT =
	"COMPLETION PROTOCOL: You are a sub-agent in an interactive session. When the task is fully complete, you MUST call the agent_done tool (no arguments): your last assistant message is delivered to the parent agent and the session closes. " +
	"If you are blocked on a decision or missing information, call the agent_ping tool with a message describing what you need. " +
	"Do not end a turn expecting the task to be picked up later — call one of these tools when done or blocked.";

/**
 * Same for auto-exit children: they close on their own after the final turn, and
 * the parent gets the last assistant message. Without this the model often ends
 * the turn with a tool call only (agent_done counts) — the parent then receives
 * an empty summary and has to resume the session to ask for a report.
 */
export const FINAL_REPORT_PROMPT =
	"FINAL REPORT: you run as a sub-agent — your last assistant message is the result delivered to the parent agent. " +
	"Write a short text report (what was done, what was verified, what was left) in the same turn you finish, before any final tool call. " +
	"A final turn that is only a tool call delivers nothing.";

/** Default system prompt for /iterate without an explicit agent definition. */
export const ITERATE_PROMPT =
	"You are an iteration sub-agent running in a FORKED copy of the parent session: the full parent conversation is your context. " +
	"Apply the task below on top of that context. Keep changes focused on the task, verify with tests when possible, " +
	"and finish with a short report: what changed, what was verified, what was left undone (if anything).";

export const PHASE_FALLBACK_PROMPTS: Record<"planner" | "worker" | "reviewer", string> = {
	planner:
		"You are a planning sub-agent. Do not implement: explore the codebase read-only and finish with a concise plan (goal, ordered steps with file paths, risks, verification commands).",
	worker:
		"You are an implementation sub-agent. Execute the given plan precisely with minimal changes, run the relevant tests, do not commit; finish with a report of changes and verification.",
	reviewer:
		"You are a code review sub-agent. Review the recent changes (git diff) for correctness, edge cases and test coverage; run available checks; finish with a verdict, issues by severity and notes. Do not fix anything yourself.",
};
