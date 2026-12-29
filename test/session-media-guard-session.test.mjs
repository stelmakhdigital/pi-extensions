/**
 * session-media-guard: hook integration and append-only SessionManager checks.
 * Run: node test/session-media-guard-session.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import { isolateGuardEnv } from "./env.mjs";
isolateGuardEnv();

const jiti = createJiti(fileURLToPath(import.meta.url));
const extension = jiti("../extensions/session-media-guard/index.ts");
const media = jiti("../extensions/session-media-guard/media.ts");
const { IMAGE_OMITTED_MARKER, CURRENT_PROMPT_WARNING, UNKNOWN_IMAGE_WARNING } = media;

const root = mkdtempSync(join(tmpdir(), "pi-session-media-guard-"));
const results = [];
const configKeys = [
	"PI_SESSION_MEDIA_GUARD_LIMIT_BYTES",
	"PI_SESSION_MEDIA_GUARD_THRESHOLD_PERCENT",
	"PI_SESSION_MEDIA_GUARD_TARGET_PERCENT",
];

async function check(name, fn) {
	try {
		await fn();
		results.push(`ok   ${name}`);
	} catch (error) {
		results.push(`FAIL ${name}: ${error?.stack ?? error}`);
	}
}

function withLimit(limit, fn) {
	const saved = new Map(configKeys.map((key) => [key, process.env[key]]));
	process.env.PI_SESSION_MEDIA_GUARD_LIMIT_BYTES = String(limit);
	process.env.PI_SESSION_MEDIA_GUARD_THRESHOLD_PERCENT = "80";
	process.env.PI_SESSION_MEDIA_GUARD_TARGET_PERCENT = "72.5";
	return Promise.resolve().then(fn).finally(() => {
		for (const key of configKeys) {
			const value = saved.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

function tempDir(name) {
	const dir = join(root, `${name}-${results.length}`);
	mkdirSync(dir, { recursive: true });
	// mkdtempSync also makes repeated check names independent of result order.
	return mkdtempSync(join(dir, "cwd-"));
}

function load() {
	const handlers = {};
	const api = {
		on(event, handler) {
			handlers[event] = handler;
			return () => {};
		},
	};
	(extension.default ?? extension)(api);
	return handlers;
}

function makeCtx(cwd, manager, { hasUI = true } = {}) {
	const notifications = [];
	const ctx = {
		cwd,
		hasUI,
		ui: {
			notify(message) {
				notifications.push(message);
			},
		},
		sessionManager: manager ?? {
			getBranch: () => [],
			buildSessionProjection: () => ({ entries: [], messages: [] }),
		},
	};
	return { ctx, notifications };
}

function crc32(buffer) {
	let crc = 0xffffffff;
	for (const byte of buffer) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
	const name = Buffer.from(type, "ascii");
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
	return Buffer.concat([length, name, data, crc]);
}

function png(width, height, label = "") {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const text = Buffer.from(`Comment\0${label}`, "utf8");
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		pngChunk("IHDR", ihdr),
		pngChunk("tEXt", text),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function image(bytes) {
	return { type: "image", data: bytes.toString("base64"), mimeType: "image/png" };
}

function text(value) {
	return { type: "text", text: value };
}

function user(content, timestamp = 1) {
	return { role: "user", content, timestamp };
}

function assistant(content, extra = {}) {
	return {
		role: "assistant",
		content,
		api: "test",
		provider: "test",
		model: "test",
		usage: { input: 0, output: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
		stopReason: "stop",
		timestamp: 2,
		...extra,
	};
}

function rawMessage(entry) {
	if (entry.type === "message") return entry.message;
	if (entry.type === "custom_message") {
		return { role: "custom", customType: entry.customType, content: entry.content };
	}
	return undefined;
}

function projection(entries) {
	const projected = entries.flatMap((entry) => {
		const message = rawMessage(entry);
		if (!message || message.role === "system") return [];
		return [{ sourceEntry: entry, messages: [message] }];
	});
	return { entries: projected, messages: projected.flatMap((entry) => entry.messages) };
}

function entry(id, message, parentId = null) {
	return { type: "message", id, parentId, timestamp: new Date(1700000000000 + id.length).toISOString(), message };
}

function managerFor(entries) {
	return {
		getBranch(fromId) {
			if (!fromId) return entries;
			const index = entries.findIndex((item) => item.id === fromId);
			return index < 0 ? [] : entries.slice(0, index + 1);
		},
		buildSessionProjection() {
			return projection(entries);
		},
	};
}

function contextEvent(messages, entries) {
	return {
		type: "context",
		messages: structuredClone(messages),
		contextEntries: projection(entries).entries,
	};
}

function boundaryEvent(messages, entries, messageEntryId, extra = {}) {
	const preview = projection(entries);
	return {
		type: "turn_end",
		message: assistant([text("done")]),
		messageEntryId,
		toolResults: [],
		toolResultEntryIds: [],
		outcome: "completed",
		entries: [],
		continue: false,
		context: {
			contextEntries: preview.entries,
			contextMessages: preview.messages,
			llmMessages: preview.messages,
			pendingMessages: [],
			canContinue: false,
		},
		...extra,
	};
}

function imageCount(content) {
	return (Array.isArray(content) ? content : []).filter((block) => block?.type === "image").length;
}

function markerCount(content) {
	return (Array.isArray(content) ? content : []).filter((block) => block?.type === "text" && block.text === IMAGE_OMITTED_MARKER).length;
}

await check("context filters oldest eligible images without mutating the clone", async () => {
	await withLimit(5000, async () => {
		const cwd = tempDir("context");
		const bytes = [png(20, 20, "a"), png(20, 20, "b"), png(20, 20, "c"), png(20, 20, "d")];
		const old = user([text("old"), image(bytes[0]), image(bytes[1])]);
		const current = user([text("current"), image(bytes[2]), image(bytes[3])]);
		const messages = [old, current];
		const entries = [entry("old", old), entry("current", current, "old")];
		const handlers = load();
		const { ctx } = makeCtx(cwd, managerFor(entries));
		await handlers.before_agent_start({ messageType: "user", prompt: "current", images: [image(bytes[2]), image(bytes[3])] }, ctx);
		await handlers.message_end({ message: current }, ctx);
		const event = contextEvent(messages, entries);
		const original = structuredClone(event.messages);
		const result = await handlers.context(event, ctx);
		assert(result?.messages, "expected a temporary filtered context");
		assert.notEqual(result.messages, event.messages);
		assert.deepEqual(event.messages, original, "the Pi-owned clone was mutated");
		assert.equal(markerCount(result.messages[0].content), 1);
		assert.equal(imageCount(result.messages[0].content), 1);
		assert.equal(imageCount(result.messages[1].content), 2, "current prompt images were removed");
		assert.equal(result.messages[0].content[0].text, "old");
	});
});

await check("context returns undefined below the exact threshold", async () => {
	await withLimit(5000, async () => {
		const cwd = tempDir("below");
		const message = user([text("small"), image(png(10, 10))]);
		const entries = [entry("small", message)];
		const handlers = load();
		const { ctx } = makeCtx(cwd, managerFor(entries));
		const result = await handlers.context(contextEvent([message], entries), ctx);
		assert.equal(result, undefined);
	});
});

await check("all queued current-run prompts survive a tool-result continuation", async () => {
	await withLimit(10000, async () => {
		const cwd = tempDir("queued");
		const bytes = [png(30, 30, "old"), png(30, 30, "q1"), png(30, 30, "q2"), png(30, 30, "tool")];
		const old = user([text("old"), image(bytes[0])]);
		const q1 = user([text("q1"), image(bytes[1])]);
		const q2 = user([text("q2"), image(bytes[2])]);
		const call = assistant([{ type: "toolCall", id: "call", name: "test", arguments: {} }], { stopReason: "toolCall" });
		const tool = { role: "toolResult", toolCallId: "call", toolName: "test", content: [text("result"), image(bytes[3])], isError: false, timestamp: 3 };
		const done = assistant([text("done")]);
		const messages = [old, q1, q2, call, tool, done];
		const entries = [entry("old", old), entry("q1", q1, "old"), entry("q2", q2, "q1"), entry("call", call, "q2"), entry("tool", tool, "call"), entry("done", done, "tool")];
		const handlers = load();
		const { ctx } = makeCtx(cwd, managerFor(entries));
		await handlers.before_agent_start({ messageType: "user", prompt: "q1", images: [image(bytes[1])] }, ctx);
		await handlers.message_end({ message: q1 }, ctx);
		await handlers.before_agent_start({ messageType: "user", prompt: "q2", images: [image(bytes[2])] }, ctx);
		await handlers.message_end({ message: q2 }, ctx);
		await handlers.message_end({ message: call }, ctx);
		await handlers.message_end({ message: tool }, ctx);
		const result = await handlers.context(contextEvent(messages, entries), ctx);
		assert(result?.messages);
		assert.equal(imageCount(result.messages[1].content), 1, "first queued prompt was treated as old");
		assert.equal(imageCount(result.messages[2].content), 1, "second queued prompt was removed");
		assert.equal(markerCount(result.messages[0].content), 1);
		assert.equal(markerCount(result.messages[4].content), 1);
		assert.equal(result.messages[3].content[0].type, "toolCall");
		assert.equal(result.messages[4].toolCallId, "call");
		const boundary = await handlers.turn_end(boundaryEvent(messages, entries, "done"), ctx);
		assert(boundary?.entries);
		const targets = boundary.entries.filter((draft) => draft.type === "context_edit").map((draft) => draft.targetId);
		assert(targets.includes("old") && targets.includes("tool"));
		assert.equal(targets.includes("q1") || targets.includes("q2"), false, "a queued prompt was persistently edited");
		assert.equal("continue" in boundary, false);
	});
});

await check("turn_end returns complete append-only drafts and never duplicates them", async () => {
	await withLimit(5000, async () => {
		const cwd = tempDir("draft");
		const bytes = [png(20, 20, "a"), png(20, 20, "b"), png(20, 20, "c"), png(20, 20, "d")];
		const old = user([text("old"), image(bytes[0]), image(bytes[1])]);
		const current = user([text("current"), image(bytes[2]), image(bytes[3])]);
		const done = assistant([text("done")]);
		const messages = [old, current, done];
		const entries = [entry("old", old), entry("current", current, "old"), entry("done", done, "current")];
		const handlers = load();
		const { ctx } = makeCtx(cwd, managerFor(entries));
		await handlers.before_agent_start({ messageType: "user", prompt: "current", images: [image(bytes[2]), image(bytes[3])] }, ctx);
		await handlers.message_end({ message: current }, ctx);
		const existing = { type: "custom", customType: "keep", data: { ok: true } };
		const event = boundaryEvent(messages, entries, "done", { entries: [existing] });
		const result = await handlers.turn_end(event, ctx);
		assert(result?.entries, "expected persistent drafts");
		assert.equal(result.entries[0], existing);
		assert.equal(result.entries.length, 2);
		assert.equal(result.entries[1].type, "context_edit");
		assert.equal(result.entries[1].targetId, "old");
		assert.equal(markerCount(result.entries[1].replacement.content), 1);
		assert.equal(imageCount(result.entries[1].replacement.content), 1);
		assert.equal("continue" in result, false);
		const duplicate = await handlers.turn_end({ ...event, entries: result.entries }, ctx);
		assert.equal(duplicate, undefined, "the same target was proposed twice");
	});
});

await check("assistant media HTTP 400 forces cleanup without a retry or response-body read", async () => {
	await withLimit(5000, async () => {
		const cwd = tempDir("http400");
		const bytes = [png(20, 20, "a"), png(20, 20, "b"), png(20, 20, "c"), png(20, 20, "d")];
		const old = user([text("old"), image(bytes[0]), image(bytes[1])]);
		const current = user([text("current"), image(bytes[2]), image(bytes[3])]);
		const failed = assistant([text("failed")], { stopReason: "error", errorMessage: "HTTP 400: total decoded media bytes (4800) exceeds 3000-byte per-request limit" });
		const messages = [old, current, failed];
		const entries = [entry("old", old), entry("current", current, "old"), entry("failed", failed, "current")];
		const handlers = load();
		const { ctx, notifications } = makeCtx(cwd, managerFor(entries));
		await handlers.before_agent_start({ messageType: "user", prompt: "current", images: [image(bytes[2]), image(bytes[3])] }, ctx);
		await handlers.message_end({ message: current }, ctx);
		const event = boundaryEvent(messages, entries, "failed", { message: failed, outcome: "error" });
		Object.defineProperty(failed, "response", { enumerable: true, get() { throw new Error("response body must not be read"); } });
		Object.defineProperty(event, "response", { get() { throw new Error("response body must not be read"); } });
		const result = await handlers.turn_end(event, ctx);
		assert(result?.entries, "HTTP 400 did not force persistent cleanup");
		assert.equal(result.entries.some((draft) => draft.targetId === "old"), true);
		assert.equal(notifications.some((warning) => warning.includes("HTTP 400")), true);
		assert.equal("continue" in result, false);
		const again = await handlers.turn_end({ ...event, entries: result.entries }, ctx);
		assert.equal(again, undefined);
	});
});

await check("oversized current prompt is retained and warned only with UI", async () => {
	await withLimit(3000, async () => {
		const cwd = tempDir("current-warning");
		const bytes = [png(20, 20, "old"), png(20, 20, "a"), png(20, 20, "b"), png(20, 20, "c")];
		const old = user([text("old"), image(bytes[0])]);
		const current = user([text("current"), image(bytes[1]), image(bytes[2]), image(bytes[3])]);
		const done = assistant([text("done")]);
		const messages = [old, current, done];
		const entries = [entry("old", old), entry("current", current, "old"), entry("done", done, "current")];
		const handlers = load();
		const ui = makeCtx(cwd, managerFor(entries));
		const event = boundaryEvent(messages, entries, "done");
		const result = await handlers.turn_end(event, ui.ctx);
		assert(result?.entries);
		assert.equal(ui.notifications.includes(CURRENT_PROMPT_WARNING), true);
		assert.equal(ui.notifications.some((message) => message.includes("reduce attachments")), true);
		assert.equal(ui.notifications.some((message) => message.includes(bytes[1].toString("base64"))), false);
		const currentDraft = result.entries.find((draft) => draft.targetId === "current");
		assert.equal(currentDraft, undefined, "current attachments were silently edited");

		const noUiHandlers = load();
		const noUi = makeCtx(cwd, managerFor(entries), { hasUI: false });
		noUi.ctx.ui.notify = () => { throw new Error("notify called without UI"); };
		const noUiResult = await noUiHandlers.turn_end(boundaryEvent(messages, entries, "done"), noUi.ctx);
		assert(noUiResult?.entries);
	});
});

await check("duplicate images and non-image blocks retain their structure", async () => {
	await withLimit(2000, async () => {
		const cwd = tempDir("structure");
		const bytes = png(20, 20, "duplicate");
		const old = assistant([
			text("keep text"),
			image(bytes),
			{ type: "toolCall", id: "call", name: "tool", arguments: { safe: true } },
			image(bytes),
			{ type: "thinking", thinking: "keep thinking" },
		], { toolCallId: "metadata-call" });
		const current = user([text("current"), image(png(10, 10))]);
		const messages = [old, current];
		const entries = [entry("old", old), entry("current", current, "old")];
		const handlers = load();
		const { ctx } = makeCtx(cwd, managerFor(entries));
		const result = await handlers.context(contextEvent(messages, entries), ctx);
		assert(result?.messages);
		assert.equal(markerCount(result.messages[0].content), 2, "duplicate blocks were not counted independently");
		assert.equal(imageCount(result.messages[0].content), 0);
		assert.equal(result.messages[0].content[0].text, "keep text");
		assert.equal(result.messages[0].content[2].type, "toolCall");
		assert.equal(result.messages[0].content[4].thinking, "keep thinking");
		assert.equal(result.messages[0].toolCallId, "metadata-call");
	});
});

await check("agent_before_settle uses the active branch and preserves existing entries", async () => {
	await withLimit(5000, async () => {
		const cwd = tempDir("settle");
		const bytes = [png(20, 20, "a"), png(20, 20, "b"), png(20, 20, "c"), png(20, 20, "d")];
		const old = user([text("old"), image(bytes[0]), image(bytes[1])]);
		const current = user([text("current"), image(bytes[2]), image(bytes[3])]);
		const done = assistant([text("done")]);
		const messages = [old, current, done];
		const entries = [entry("old", old), entry("current", current, "old"), entry("done", done, "current")];
		const manager = managerFor(entries);
		let activeBranchCalls = 0;
		const getBranch = manager.getBranch;
		manager.getBranch = (fromId) => {
			if (fromId === undefined) activeBranchCalls++;
			return getBranch(fromId);
		};
		const handlers = load();
		const { ctx } = makeCtx(cwd, manager);
		await handlers.before_agent_start({ messageType: "user", prompt: "current", images: [image(bytes[2]), image(bytes[3])] }, ctx);
		await handlers.message_end({ message: current }, ctx);
		const existing = { type: "custom", customType: "keep" };
		const event = boundaryEvent(messages, entries, "done", { entries: [existing] });
		event.type = "agent_before_settle";
		delete event.context.contextEntries;
		const result = await handlers.agent_before_settle(event, ctx);
		assert(result?.entries);
		assert.equal(result.entries[0], existing);
		assert.equal(result.entries[1].targetId, "old");
		assert.equal("continue" in result, false);
		assert(activeBranchCalls > 0, "settle did not read the active branch");
	});
});

await check("trailing custom prompt images are protected before an assistant response", async () => {
	await withLimit(3000, async () => {
		const cwd = tempDir("custom-fallback");
		const bytes = [png(20, 20, "old-a"), png(20, 20, "old-b"), png(20, 20, "current"), png(20, 20, "custom")];
		const old = user([text("old"), image(bytes[0]), image(bytes[1])]);
		const current = user([text("current"), image(bytes[2])]);
		const customEntry = {
			type: "custom_message", id: "custom", parentId: "current", timestamp: new Date().toISOString(),
			customType: "test", content: [text("custom"), image(bytes[3])], display: true,
		};
		const custom = rawMessage(customEntry);
		const done = assistant([text("done")]);
		const messages = [old, current, custom, done];
		const entries = [entry("old", old), entry("current", current, "old"), customEntry, entry("done", done, "custom")];
		const handlers = load();
		const { ctx } = makeCtx(cwd, managerFor(entries));
		const result = await handlers.context(contextEvent(messages, entries), ctx);
		assert(result?.messages);
		assert.equal(markerCount(result.messages[0].content), 2);
		assert.equal(imageCount(result.messages[1].content), 1);
		assert.equal(imageCount(result.messages[2].content), 1, "trailing custom attachment was removed");
	});
});

await check("unknown images produce UI-only conservative warnings", async () => {
	await withLimit(5000, async () => {
		const cwd = tempDir("unknown");
		const message = user([text("unknown"), { type: "image", data: "not-valid-base64", mimeType: "image/png" }]);
		const entries = [entry("unknown", message)];
		const handlers = load();
		const { ctx, notifications } = makeCtx(cwd, managerFor(entries));
		const result = await handlers.context(contextEvent([message], entries), ctx);
		assert.equal(result, undefined, "a protected unknown image should not be silently removed");
		assert(notifications.includes(UNKNOWN_IMAGE_WARNING));
		assert(notifications.includes(CURRENT_PROMPT_WARNING));
		assert.equal(notifications.some((warning) => warning.includes("not-valid-base64")), false);
	});
});

await check("real JSONL SessionManager applies drafts without rewriting raw messages or PNG", async () => {
	await withLimit(268435456, async () => {
		const cwd = tempDir("real-session");
		const sessionDir = join(cwd, "sessions");
		mkdirSync(sessionDir, { recursive: true });
		const sessionPath = join(sessionDir, "synthetic.jsonl");
		const companionPath = join(cwd, "companion.png");
		// 78M + 81M + 84M + 60M RGB bytes: above 256 MiB, while the
		// protected current prompt remains below the effective limit.
		const old1Bytes = png(10000, 2600, "old-1");
		const old2Bytes = png(10000, 2700, "old-2");
		const newestBytes = png(10000, 2800, "newest-eligible");
		const currentBytes = png(10000, 2000, "current");
		writeFileSync(companionPath, old1Bytes);
		const companionBefore = readFileSync(companionPath);
		const old1 = user([text("old one"), image(old1Bytes)]);
		const old2 = user([text("old two"), image(old2Bytes)]);
		const newest = user([text("newest eligible"), image(newestBytes)]);
		const current = user([text("current"), image(currentBytes)]);
		const done = assistant([text("done")]);
		const messages = [old1, old2, newest, current, done];
		const ids = ["old-1", "old-2", "newest", "current", "done"];
		const entries = messages.map((message, index) => entry(ids[index], message, index ? ids[index - 1] : null));
		const header = { type: "session", version: 3, id: "00000000-0000-4000-8000-000000000001", timestamp: new Date().toISOString(), cwd };
		writeFileSync(sessionPath, `${[header, ...entries].map((item) => JSON.stringify(item)).join("\n")}\n`);
		const manager = SessionManager.open(sessionPath, sessionDir, cwd);
		const rawBefore = new Map(entries.map((item) => [item.id, JSON.stringify(manager.getEntry(item.id))]));
		const fileBefore = readFileSync(sessionPath);
		const handlers = load();
		// The extension receives a read-only facade; all writes below are done
		// by the test through the concrete manager after receiving drafts.
		const readOnly = {
			getBranch: manager.getBranch.bind(manager),
			buildSessionProjection: manager.buildSessionProjection.bind(manager),
			getEntry: manager.getEntry.bind(manager),
		};
		const { ctx, notifications } = makeCtx(cwd, readOnly);
		await handlers.before_agent_start({ messageType: "user", prompt: "current", images: [image(currentBytes)] }, ctx);
		await handlers.message_end({ message: current }, ctx);
		const initialProjection = manager.buildSessionProjection();
		const context = {
			type: "context",
			messages: structuredClone(initialProjection.messages.filter((message) => message.role !== "system")),
			contextEntries: initialProjection.entries,
		};
		const temporary = await handlers.context(context, ctx);
		assert(temporary?.messages, "real oversized session was not filtered");
		assert.deepEqual(readFileSync(sessionPath), fileBefore, "context-only filtering changed JSONL");
		const event = boundaryEvent(messages, entries, "done");
		// Use the concrete manager's current projection as the boundary preview.
		event.context = {
			...event.context,
			contextEntries: initialProjection.entries,
			contextMessages: initialProjection.messages,
			llmMessages: initialProjection.messages,
		};
		const boundary = await handlers.turn_end(event, ctx);
		assert(boundary?.entries, "real session did not produce drafts");
		const drafts = boundary.entries.filter((draft) => draft.type === "context_edit");
		assert(drafts.length >= 2, "oldest eligible images were not cleaned");
		for (const draft of drafts) manager.appendContextEdit(draft.targetId, draft.replacement);
		const projected = manager.buildSessionProjection();
		const projectedMessages = projected.messages;
		assert(media.measureMessages(projectedMessages).totalBytes <= 268435456, "projected RGB budget exceeds 256 MiB");
		assert.equal(markerCount(projectedMessages[0].content), 1);
		assert.equal(markerCount(projectedMessages[1].content), 1);
		assert.equal(imageCount(projectedMessages[2].content), 1, "newest eligible image was not retained");
		assert.equal(imageCount(projectedMessages[3].content), 1, "current image was removed");
		for (const item of entries) assert.equal(JSON.stringify(manager.getEntry(item.id)), rawBefore.get(item.id), `raw entry ${item.id} changed`);
		assert.deepEqual(readFileSync(companionPath), companionBefore, "companion PNG changed");
		assert.equal(notifications.includes(CURRENT_PROMPT_WARNING), false);
		const rawAfter = manager.getEntries().filter((item) => item.type === "message");
		assert.equal(rawAfter.length, entries.length);
	});
});

await check("boundary without preview keeps tool-result provenance", async () => {
	await withLimit(1000, async () => {
		const cwd = tempDir("boundary-provenance");
		const old = assistant([text("old"), image(png(20, 20))]);
		const current = user([text("current"), image(png(1, 1))]);
		const done = assistant([text("done")]);
		const tool = {
			role: "toolResult",
			toolCallId: "call",
			toolName: "test",
			content: [text("result"), image(png(20, 20))],
			isError: false,
			timestamp: 3,
		};
		const messages = [old, current, done, tool];
		const entries = [
			entry("old", old),
			entry("current", current, "old"),
			entry("done", done, "current"),
			entry("tool", tool, "done"),
		];
		const handlers = load();
		const { ctx } = makeCtx(cwd, managerFor(entries));
		const event = boundaryEvent(messages, entries, "done");
		delete event.context.contextEntries;
		const result = await handlers.turn_end(event, ctx);
		assert(result?.entries);
		const targets = result.entries
			.filter((draft) => draft.type === "context_edit")
			.map((draft) => draft.targetId);
		assert(targets.includes("old") && targets.includes("tool"), "tool result lost its source entry");
		assert.equal("continue" in result, false);
	});
});

await check("queued prompt matching does not depend on base64 identity", async () => {
	await withLimit(4000, async () => {
		const cwd = tempDir("shape-matching");
		const old = assistant([text("old"), image(png(10, 10))]);
		const q1 = user([text("q1"), image(png(1000, 1))]);
		const q2 = user([text("q2"), image(png(10, 10))]);
		const messages = [old, q1, q2];
		const handlers = load();
		const { ctx } = makeCtx(cwd);
		await handlers.agent_start({ type: "agent_start" }, ctx);
		await handlers.message_end({ message: q1 }, ctx);
		await handlers.message_end({ message: q2 }, ctx);
		const cloned = structuredClone(messages);
		cloned[1].content[1].data = image(png(20, 20)).data;
		cloned[2].content[1].data = image(png(30, 30)).data;
		const result = await handlers.context({ type: "context", messages: cloned }, ctx);
		assert(result?.messages);
		assert.equal(markerCount(result.messages[0].content), 1);
		assert.equal(imageCount(result.messages[1].content), 1, "first queued prompt was matched by base64");
		assert.equal(imageCount(result.messages[2].content), 1, "second queued prompt was removed");
	});
});

await check("HTTP 400 state is isolated between factory instances", async () => {
	await withLimit(10000, async () => {
		const cwd = tempDir("factory-state");
		const old = assistant([text("old"), image(png(50, 50))]);
		const current = user([text("current"), image(png(1, 1))]);
		const failed = assistant([text("failed")], {
			stopReason: "error",
			errorMessage: "HTTP 400: total decoded media bytes (7500) exceeds 5000-byte per-request limit",
		});
		const messages = [old, current, failed];
		const entries = [entry("old", old), entry("current", current, "old"), entry("failed", failed, "current")];
		const first = load();
		const second = load();
		const firstCtx = makeCtx(cwd, managerFor(entries)).ctx;
		const secondCtx = makeCtx(cwd, managerFor(entries.slice(0, 2))).ctx;
		const firstResult = await first.turn_end(
			boundaryEvent(messages, entries, "failed", { message: failed, outcome: "error" }),
			firstCtx,
		);
		assert(firstResult?.entries, "the first factory did not handle HTTP 400");
		const nextContext = await first.context(
			contextEvent([old, current], entries.slice(0, 2)),
			firstCtx,
		);
		assert(nextContext?.messages, "the same factory did not clean the next context after HTTP 400");
		assert.equal(markerCount(nextContext.messages[0].content), 1);
		assert.equal(imageCount(nextContext.messages[1].content), 1, "current prompt was removed after HTTP 400");
		const secondResult = await second.context(
			contextEvent([old, current], entries.slice(0, 2)),
			secondCtx,
		);
		assert.equal(secondResult, undefined, "HTTP 400 state leaked into another factory");
	});
});

for (const result of results) console.log(result);
const failed = results.filter((result) => result.startsWith("FAIL"));
rmSync(root, { recursive: true, force: true });
if (failed.length) {
	console.error(`${failed.length} of ${results.length} checks failed`);
	process.exit(1);
}
console.log(`all checks passed (${results.length})`);
