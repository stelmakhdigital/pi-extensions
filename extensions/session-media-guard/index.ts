import type {
	ContextEditEntryDraft,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	CURRENT_PROMPT_WARNING,
	UNKNOWN_IMAGE_WARNING,
	filterMessages,
	isMediaLimitError,
	readConfig,
	type FilterResult,
} from "./media.ts";

type Message = any;
type SourceEntry = any;
type Slot = {
	message: Message;
	sourceMessage?: Message;
	sourceEntry?: SourceEntry;
	sourceId?: string;
	contributions?: number;
};
type MediaError = { reportedLimitBytes?: number };
type GuardState = {
	runActive: boolean;
	promptRecords: Message[];
	pendingPrompts: Message[];
	observedMediaError?: MediaError;
	notified: Set<string>;
};

const HTTP_400_WARNING =
	"session-media-guard: media request limit returned HTTP 400; old images will be omitted from the next context";
const GUARD_ERROR_WARNING =
	"session-media-guard: could not evaluate the media budget; the request was not changed";

function freshState(): GuardState {
	return {
		runActive: false,
		promptRecords: [],
		pendingPrompts: [],
		notified: new Set(),
	};
}

function resetState(state: GuardState): void {
	state.runActive = false;
	state.promptRecords = [];
	state.pendingPrompts = [];
	state.observedMediaError = undefined;
	state.notified = new Set();
}

function isCustomMessage(message: Message): boolean {
	return message?.role === "custom" || message?.type === "custom_message";
}

function isPromptMessage(message: Message): boolean {
	return message?.role === "user" || isCustomMessage(message);
}

function contentOf(message: Message): any {
	return message && typeof message === "object" ? message.content : undefined;
}

/**
 * A shape deliberately excludes image data. It is used only to align cloned
 * messages and delivered prompt records, never to estimate an image budget.
 */
function contentShape(content: any): string {
	if (typeof content === "string") return JSON.stringify(["string", content]);
	if (!Array.isArray(content)) return JSON.stringify(["other", typeof content]);
	return JSON.stringify(content.map((block) => {
		if (block?.type === "image") return ["image"];
		if (block?.type === "text") return ["text", block.text];
		if (block?.type === "toolCall") return ["toolCall", block.id, block.name];
		if (block?.type === "thinking") return ["thinking", block.thinking];
		return [block?.type ?? "unknown"];
	}));
}

function messageShape(message: Message): string {
	return JSON.stringify([
		message?.role,
		message?.customType,
		message?.toolCallId,
		message?.toolName,
		contentShape(contentOf(message)),
	]);
}

function rawMessage(entry: SourceEntry): Message | undefined {
	if (entry?.type === "message") return entry.message;
	if (entry?.type === "custom_message") {
		return {
			role: "custom",
			customType: entry.customType,
			content: entry.content,
			display: entry.display,
			details: entry.details,
		};
	}
	return undefined;
}

function slotsFromEntry(entry: SourceEntry): Slot[] {
	const sourceMessage = rawMessage(entry);
	if (!sourceMessage || sourceMessage.role === "system") return [];
	return [{
		message: sourceMessage,
		sourceMessage,
		sourceEntry: entry,
		sourceId: typeof entry?.id === "string" ? entry.id : undefined,
		contributions: 1,
	}];
}

function slotsFromProjectedEntry(projected: any): Slot[] {
	if (!projected) return [];
	if (!projected.sourceEntry) return slotsFromEntry(projected);
	if (!Array.isArray(projected.messages)) return [];
	const sourceMessage = rawMessage(projected.sourceEntry);
	const sourceId = typeof projected.sourceEntry.id === "string" ? projected.sourceEntry.id : undefined;
	const messages = projected.messages.filter((message: Message) => message?.role !== "system");
	return messages.map((message: Message) => ({
		message,
		sourceMessage,
		sourceEntry: projected.sourceEntry,
		sourceId,
		contributions: messages.length,
	}));
}

function normalizeProjectedEntries(entries: any): Slot[] {
	if (!Array.isArray(entries)) return [];
	return entries.flatMap((entry) => slotsFromProjectedEntry(entry));
}

function branchSlots(ctx: ExtensionContext, event: any, boundary: "context" | "turn_end" | "settle"): Slot[] {
	try {
		const manager = ctx.sessionManager as any;
		const branch = boundary === "turn_end" && typeof event?.messageEntryId === "string"
			? manager.getBranch(event.messageEntryId)
			: manager.getBranch();
		return normalizeProjectedEntries(branch);
	} catch {
		return [];
	}
}

function projectionSlots(ctx: ExtensionContext): Slot[] {
	try {
		const projection = (ctx.sessionManager as any).buildSessionProjection?.();
		return normalizeProjectedEntries(projection?.entries);
	} catch {
		return [];
	}
}

function eventProjectionSlots(event: any): Slot[] | undefined {
	const entries = event?.contextEntries ?? event?.context?.contextEntries;
	return Array.isArray(entries) ? normalizeProjectedEntries(entries) : undefined;
}

function alignSlots(messages: Message[], projected: Slot[]): Slot[] {
	if (projected.length === messages.length
		&& projected.every((slot, index) => messageShape(slot.message) === messageShape(messages[index]))) {
		return messages.map((message, index) => ({ ...projected[index], message }));
	}
	const result: Slot[] = [];
	let cursor = 0;
	for (const message of messages) {
		let found = -1;
		for (let index = cursor; index < projected.length; index++) {
			if (messageShape(projected[index].message) === messageShape(message)) {
				found = index;
				break;
			}
		}
		if (found >= 0) {
			result.push({ ...projected[found], message });
			cursor = found + 1;
		} else {
			result.push({ message, sourceMessage: message });
		}
	}
	return result;
}

function contextSlots(
	event: any,
	ctx: ExtensionContext,
	messages: Message[],
	boundary: "context" | "turn_end" | "settle",
): Slot[] {
	let projected = eventProjectionSlots(event);
	if (!projected?.length && boundary === "context") {
		projected = projectionSlots(ctx);
		if (!projected?.length) projected = branchSlots(ctx, event, boundary);
	} else if (!projected?.length) {
		// turn_end's messageEntryId branch can end before its tool results.
		// Prefer the fuller projection, while still consulting the active branch.
		const fromBranch = branchSlots(ctx, event, boundary);
		const fromProjection = projectionSlots(ctx);
		projected = fromProjection.length >= fromBranch.length ? fromProjection : fromBranch;
	}
	return alignSlots(messages, projected ?? []);
}

function fallbackPromptIndexes(messages: Message[]): number[] {
	const indexes = new Set<number>();
	let lastUser = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index]?.role === "user") {
			lastUser = index;
			break;
		}
	}
	if (lastUser >= 0) {
		indexes.add(lastUser);
		for (let index = lastUser + 1; index < messages.length; index++) {
			if (isCustomMessage(messages[index])) indexes.add(index);
		}
	} else {
		for (let index = messages.length - 1; index >= 0; index--) {
			if (isCustomMessage(messages[index])) {
				indexes.add(index);
				break;
			}
		}
	}
	return [...indexes].sort((a, b) => a - b);
}

function matchesRecord(message: Message, record: Message): boolean {
	if (!message || !record) return false;
	if (message === record) return true;
	if (record.role === "user" && message.role !== "user") return false;
	if ((record.role === "custom" || record.type === "custom_message")
		&& !isCustomMessage(message)) return false;
	if (record.customType && message.customType !== record.customType) return false;
	return contentShape(contentOf(message)) === contentShape(contentOf(record));
}

function protectedPromptIndexes(
	state: GuardState,
	messages: Message[],
	slots: Slot[],
): number[] {
	if (state.promptRecords.length === 0) return fallbackPromptIndexes(messages);
	const matched = new Set<number>();
	const used = new Set<number>();
	// Assign identical prompts from newest to oldest so two identical queued
	// messages remain two distinct protected messages.
	for (let recordIndex = state.promptRecords.length - 1; recordIndex >= 0; recordIndex--) {
		const record = state.promptRecords[recordIndex];
		for (let index = slots.length - 1; index >= 0; index--) {
			if (used.has(index)) continue;
			const slot = slots[index];
			if (!matchesRecord(slot.sourceMessage ?? slot.message, record)
				&& !matchesRecord(slot.message, record)) continue;
			matched.add(index);
			used.add(index);
			break;
		}
	}
	if (matched.size === 0) return fallbackPromptIndexes(messages);
	// A message delivered without a lifecycle event is still protected when it
	// is newer than the newest identified prompt.
	const latest = Math.max(...matched);
	for (let index = latest + 1; index < messages.length; index++) {
		if (isPromptMessage(messages[index])) matched.add(index);
	}
	return [...matched].sort((a, b) => a - b);
}

function rememberMediaError(state: GuardState, message: Message): void {
	if (message?.role !== "assistant" || typeof message.errorMessage !== "string") return;
	const match = isMediaLimitError(message.errorMessage);
	if (!match.matched) return;
	state.observedMediaError = {
		reportedLimitBytes: match.reportedLimitBytes ?? state.observedMediaError?.reportedLimitBytes,
	};
}

function rememberErrors(state: GuardState, messages: readonly Message[]): void {
	for (const message of messages) rememberMediaError(state, message);
}

function notify(state: GuardState, ctx: ExtensionContext, key: string, warning: string): void {
	if (!ctx.hasUI || state.notified.has(key) || typeof ctx.ui?.notify !== "function") return;
	try {
		const result = ctx.ui.notify(warning);
		if (result && typeof (result as any).catch === "function") (result as any).catch(() => {});
		state.notified.add(key);
	} catch {
		// Notifications are best-effort and must never affect the request.
	}
}

function filterForHook(
	state: GuardState,
	event: any,
	ctx: ExtensionContext,
	messages: Message[],
	slots: Slot[],
	boundary: boolean,
): FilterResult | undefined {
	rememberErrors(state, messages);
	let config;
	try {
		config = readConfig(ctx.cwd || process.cwd());
	} catch {
		notify(state, ctx, "config", GUARD_ERROR_WARNING);
		return undefined;
	}
	const protectedIndexes = protectedPromptIndexes(state, messages, slots);
	let result: FilterResult;
	try {
		result = filterMessages(messages, config, {
			protectedMessageIndexes: protectedIndexes,
			protectFallback: false,
			force: state.observedMediaError !== undefined,
			reportedLimitBytes: state.observedMediaError?.reportedLimitBytes,
		});
	} catch {
		notify(state, ctx, "filter", GUARD_ERROR_WARNING);
		return undefined;
	}
	if (result.measurement.unknownCount > 0) {
		notify(state, ctx, `unknown:${result.measurement.unknownCount}`, UNKNOWN_IMAGE_WARNING);
	}
	if (result.currentPromptExceeded) {
		notify(
			state,
			ctx,
			`current:${protectedIndexes.join(",")}:${result.totalBytes}:${result.limitBytes}`,
			CURRENT_PROMPT_WARNING,
		);
	}
	if (state.observedMediaError) {
		notify(state, ctx, `http400:${state.observedMediaError.reportedLimitBytes ?? "unknown"}`, HTTP_400_WARNING);
	}
	return result;
}

function editableSource(slot: Slot): boolean {
	const entry = slot.sourceEntry;
	if (entry?.type === "custom_message") return true;
	if (entry?.type !== "message") return false;
	return entry.message?.role === "user"
		|| entry.message?.role === "assistant"
		|| entry.message?.role === "toolResult";
}

function makeDrafts(event: any, original: Message[], filtered: Message[], slots: Slot[]): ContextEditEntryDraft[] {
	if (original.length !== filtered.length) return [];
	const existingTargets = new Set<string>();
	for (const entry of event.entries ?? []) {
		if (entry?.type === "context_edit" && typeof entry.targetId === "string") {
			existingTargets.add(entry.targetId);
		}
	}
	const changes = new Map<string, { slot: Slot; content: any; count: number }>();
	for (let index = 0; index < original.length; index++) {
		if (contentShape(contentOf(original[index])) === contentShape(contentOf(filtered[index]))) continue;
		const slot = slots[index];
		const targetId = slot?.sourceId;
		if (!targetId || existingTargets.has(targetId) || !editableSource(slot)
			|| (slot.contributions ?? 1) !== 1) continue;
		const previous = changes.get(targetId);
		if (previous) previous.count++;
		else changes.set(targetId, { slot, content: contentOf(filtered[index]), count: 1 });
	}
	const drafts: ContextEditEntryDraft[] = [];
	for (const [targetId, change] of changes) {
		// Never guess when one source entry has several projected contributions.
		if (change.count !== 1) continue;
		drafts.push({
			type: "context_edit",
			targetId,
			replacement: { content: change.content },
		});
	}
	return drafts;
}

export default function sessionMediaGuard(pi: ExtensionAPI): void {
	const state = freshState();

	pi.on("session_start", () => resetState(state));
	pi.on("before_agent_start", () => {
		if (!state.runActive) {
			state.promptRecords = state.pendingPrompts.splice(0);
			state.observedMediaError = undefined;
			state.notified = new Set();
		}
		state.runActive = true;
	});
	pi.on("agent_start", () => {
		if (!state.runActive) {
			state.promptRecords.push(...state.pendingPrompts.splice(0));
			state.runActive = true;
		}
	});
	pi.on("message_end", (event) => {
		rememberMediaError(state, event.message);
		if (!isPromptMessage(event.message)) return;
		const records = state.runActive ? state.promptRecords : state.pendingPrompts;
		if (!records.some((record) => record === event.message)) records.push(event.message);
	});
	pi.on("agent_settled", () => {
		// Keep prompt provenance for a possible continuation; a new
		// before_agent_start or session_start explicitly resets it.
		state.runActive = false;
	});

	pi.on("context", (event, ctx) => {
		const messages = Array.isArray(event.messages) ? event.messages : [];
		const slots = contextSlots(event, ctx, messages, "context");
		const result = filterForHook(state, event, ctx, messages, slots, false);
		if (!result?.changed) return undefined;
		return { messages: result.messages };
	});

	const onBoundary = (event: any, ctx: ExtensionContext, boundary: "turn_end" | "settle") => {
		rememberMediaError(state, event.message);
		let messages: Message[];
		const contextMessages = event.context?.contextMessages ?? event.contextMessages;
		if (Array.isArray(contextMessages)) {
			messages = contextMessages.filter((message: Message) => message?.role !== "system");
		} else {
			try {
				messages = ((ctx.sessionManager as any).buildSessionProjection?.().messages ?? [])
					.filter((message: Message) => message?.role !== "system");
			} catch {
				messages = [];
			}
		}
		const slots = contextSlots(event, ctx, messages, boundary);
		const result = filterForHook(state, event, ctx, messages, slots, boundary === "turn_end");
		if (!result?.changed) return undefined;
		const drafts = makeDrafts(event, messages, result.messages, slots);
		if (drafts.length === 0) return undefined;
		// Omitting `continue` preserves the existing decision and never asks for
		// another model turn, including after a matched HTTP 400.
		return { entries: [...(event.entries ?? []), ...drafts] };
	};

	pi.on("turn_end", (event, ctx) => onBoundary(event, ctx, "turn_end"));
	pi.on("agent_before_settle", (event, ctx) => onBoundary(event, ctx, "settle"));
}
