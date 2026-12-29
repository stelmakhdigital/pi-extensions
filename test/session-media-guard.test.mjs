import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const {
	DEFAULT_LIMIT_BYTES,
	DEFAULT_THRESHOLD_PERCENT,
	DEFAULT_TARGET_PERCENT,
	IMAGE_OMITTED_MARKER,
	SATURATED_BUDGET,
	CURRENT_PROMPT_WARNING,
	UNKNOWN_IMAGE_WARNING,
	measureImage,
	measureMessages,
	filterMessages,
	isMediaLimitError,
	parseConfig,
	readConfig,
} = jiti("../extensions/session-media-guard/media.ts");

const results = [];
function check(name, fn) {
	try {
		fn();
		results.push(["ok", name]);
		console.log(`ok   ${name}`);
	} catch (error) {
		results.push(["FAIL", name]);
		console.log(`FAIL ${name}: ${error?.stack ?? error}`);
	}
}

function png(width, height) {
	const data = Buffer.alloc(33);
	Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(data);
	data.writeUInt32BE(13, 8);
	data.write("IHDR", 12, "ascii");
	data.writeUInt32BE(width, 16);
	data.writeUInt32BE(height, 20);
	data[24] = 8;
	data[25] = 2;
	return data.toString("base64");
}

function jpeg(width, height, withAppSegment = false) {
	const parts = [Buffer.from([0xff, 0xd8])];
	if (withAppSegment) parts.push(Buffer.from([0xff, 0xe0, 0, 4, 0, 0]));
	const sof = Buffer.alloc(17);
	sof.writeUInt16BE(17, 0);
	sof[2] = 8;
	sof.writeUInt16BE(height, 3);
	sof.writeUInt16BE(width, 5);
	sof[7] = 3;
	for (let component = 0; component < 3; component++) {
		sof[8 + component * 3] = component + 1;
		sof[9 + component * 3] = 0x11;
		sof[10 + component * 3] = 0;
	}
	parts.push(Buffer.from([0xff, 0xc0]), sof, Buffer.from([0xff, 0xd9]));
	return Buffer.concat(parts).toString("base64");
}

const image = (data, mimeType = "image/png") => ({ type: "image", data, mimeType });
const marker = () => ({ type: "text", text: IMAGE_OMITTED_MARKER });
const text = (value) => ({ type: "text", text: value });

check("PNG dimensions produce exact width × height × 3 RGB budget", () => {
	const measured = measureImage(image(png(3, 2)));
	assert.equal(measured.format, "png");
	assert.equal(measured.estimated, false);
	assert.equal(measured.width, 3);
	assert.equal(measured.height, 2);
	assert.equal(measured.bytes, 18);
});

check("JPEG SOF dimensions skip preceding segments and produce exact RGB budget", () => {
	const measured = measureImage(image(jpeg(4, 5, true), "image/jpeg"));
	assert.equal(measured.format, "jpeg");
	assert.equal(measured.estimated, false);
	assert.equal(measured.width, 4);
	assert.equal(measured.height, 5);
	assert.equal(measured.bytes, 60);
});

check("unsupported, truncated, and malformed images use saturated conservative budgets", () => {
	for (const data of [
		Buffer.from("GIF89a").toString("base64"),
		png(2, 2).slice(0, 12),
		"not base64!!!",
	]) {
		const measured = measureImage(image(data));
		assert.equal(measured.format, "unknown");
		assert.equal(measured.estimated, true);
		assert.equal(measured.bytes, SATURATED_BUDGET);
		assert(measured.bytes >= Buffer.from(data.replace(/[^A-Za-z0-9+/=]/g, ""), "base64").length);
	}
	for (const mismatched of [
		image(png(2, 2), "image/gif"),
		image(jpeg(2, 2), "image/png"),
	]) {
		const measured = measureImage(mismatched);
		assert.equal(measured.format, "unknown");
		assert.equal(measured.estimated, true);
		assert.equal(measured.bytes, SATURATED_BUDGET);
	}
});

check("message measurement keeps ordered locations and counts duplicates independently", () => {
	const duplicate = image(png(2, 3));
	const messages = [
		{ role: "user", content: [text("before"), duplicate, duplicate] },
		{ role: "assistant", content: [{ type: "thinking", thinking: "t" }, image(jpeg(4, 5), "image/jpeg")] },
	];
	const measured = measureMessages(messages);
	assert.equal(measured.images.length, 3);
	assert.deepEqual(measured.images.map((x) => [x.messageIndex, x.contentIndex]), [[0, 1], [0, 2], [1, 1]]);
	assert.equal(measured.totalBytes, 18 + 18 + 60);
	assert.equal(measured.unknownCount, 0);
	assert.equal(measureMessages([{ role: "user", content: [image("bad")] }]).unknownCount, 1);
});

check("below threshold leaves the original message array untouched", () => {
	const messages = [
		{ role: "assistant", content: [image(png(1, 1))] },
		{ role: "user", content: "current" },
	];
	const result = filterMessages(messages, { limitBytes: 1000, thresholdPercent: 80, targetPercent: 70 });
	assert.equal(result.triggered, false);
	assert.equal(result.changed, false);
	assert.equal(result.messages, messages);
	assert.equal(result.remainingBytes, 3);
});

check("exactly 80% triggers cleanup and cleanup stops at the target", () => {
	const messages = [
		{ role: "assistant", content: [image(png(20, 12))] }, // 720 = 80% of 900
		{ role: "user", content: "current" },
	];
	const result = filterMessages(messages, { limitBytes: 900, thresholdPercent: 80, targetPercent: 70 });
	assert.equal(result.triggered, true);
	assert.equal(result.omittedCount, 1);
	assert.equal(result.remainingBytes, 0);
	assert.deepEqual(result.messages[0].content[0], marker());
});

check("duplicate image blocks each receive their own exact marker", () => {
	const duplicate = image(png(10, 10));
	const messages = [
		{ role: "assistant", content: [duplicate, duplicate, text("keep")] },
		{ role: "user", content: "current" },
	];
	const result = filterMessages(messages, { limitBytes: 100, thresholdPercent: 80, targetPercent: 1 });
	assert.equal(result.omittedCount, 2);
	assert.deepEqual(result.messages[0].content, [marker(), marker(), text("keep")]);
	assert.deepEqual(messages[0].content, [duplicate, duplicate, text("keep")]);
});

check("default cleanup target is no greater than 72.5 percent", () => {
	const messages = [
		{ role: "assistant", content: [image(png(4096, 4096)), image(png(8192, 8192)), image(png(4096, 4096))] },
		{ role: "user", content: "current" },
	];
	const result = filterMessages(messages, undefined);
	assert.equal(result.limitBytes, DEFAULT_LIMIT_BYTES);
	assert.equal(result.omittedCount, 2);
	assert(result.remainingBytes <= DEFAULT_LIMIT_BYTES * DEFAULT_TARGET_PERCENT / 100);
});

check("oldest-first filtering preserves text, thinking, tool calls, metadata, and current prompt", () => {
	const oldImage = image(png(10, 10)); // 300
	const middleImage = image(jpeg(20, 10), "image/jpeg"); // 600
	const newestImage = image(png(10, 10)); // 300
	const currentImage = image(png(1, 1)); // 3, protected
	const thinking = { type: "thinking", thinking: "keep me", thinkingSignature: "sig" };
	const toolCall = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } };
	const messages = [
		{ role: "user", customField: { keep: true }, content: [text("old"), oldImage] },
		{ role: "assistant", api: "test", content: [thinking, toolCall, middleImage] },
		{ role: "toolResult", toolCallId: "call-1", details: { keep: 1 }, content: [newestImage] },
		{ role: "user", content: [text("current"), currentImage] },
	];
	const original = structuredClone(messages);
	const result = filterMessages(messages, { limitBytes: 1000, thresholdPercent: 80, targetPercent: 70 });
	assert.deepEqual(result.omitted.map((x) => x.messageIndex), [0, 1]);
	assert.equal(result.remainingBytes, 303);
	assert.deepEqual(result.messages[0].content[1], marker());
	assert.deepEqual(result.messages[1].content[2], marker());
	assert.deepEqual(result.messages[0].content[0], text("old"));
	assert.deepEqual(result.messages[1].content[0], thinking);
	assert.deepEqual(result.messages[1].content[1], toolCall);
	assert.equal(result.messages[0].customField.keep, true);
	assert.equal(result.messages[1].api, "test");
	assert.equal(result.messages[2].toolCallId, "call-1");
	assert.deepEqual(result.messages[2].details, { keep: 1 });
	assert.deepEqual(result.messages[2].content[0], newestImage);
	assert.deepEqual(result.messages[3].content[1], currentImage);
	assert.deepEqual(messages, original);
});

check("a trailing custom message is protected in addition to the last user prompt", () => {
	const oldImage = image(png(20, 15)); // 900
	const currentImage = image(png(1, 1));
	const customImage = image(jpeg(2, 2), "image/jpeg");
	const messages = [
		{ role: "assistant", content: [oldImage] },
		{ role: "user", content: [currentImage] },
		{ role: "custom", customType: "test", display: true, content: [customImage] },
	];
	const result = filterMessages(messages, { limitBytes: 1000, thresholdPercent: 80, targetPercent: 70 });
	assert.deepEqual(result.omitted.map((x) => x.messageIndex), [0]);
	assert.deepEqual(result.messages[1].content[0], currentImage);
	assert.deepEqual(result.messages[2].content[0], customImage);
	assert.equal(result.messages[2].customType, "test");
});

check("an oversized current prompt is retained, older images are cleaned, and warning is returned", () => {
	const oldImage = image(png(10, 10));
	const currentImage = image(png(20, 20)); // 1200 > 1000
	const messages = [
		{ role: "assistant", content: [oldImage] },
		{ role: "user", content: [currentImage] },
	];
	const result = filterMessages(messages, { limitBytes: 1000, thresholdPercent: 80, targetPercent: 70 });
	assert.equal(result.currentPromptExceeded, true);
	assert.equal(result.omittedCount, 1);
	assert.deepEqual(result.messages[0].content[0], marker());
	assert.deepEqual(result.messages[1].content[0], currentImage);
	assert(result.warnings.includes(CURRENT_PROMPT_WARNING));
});

check("unknown current-prompt images remain protected and produce both warnings", () => {
	const currentImage = image("bad");
	const messages = [
		{ role: "assistant", content: [image(png(10, 10))] },
		{ role: "user", content: [currentImage] },
	];
	const result = filterMessages(messages, { limitBytes: 1000, thresholdPercent: 80, targetPercent: 70 });
	assert.equal(result.omittedCount, 1);
	assert.equal(result.currentPromptExceeded, true);
	assert.equal(result.remainingBytes, SATURATED_BUDGET);
	assert.deepEqual(result.messages[1].content[0], currentImage);
	assert(result.warnings.includes(UNKNOWN_IMAGE_WARNING));
	assert(result.warnings.includes(CURRENT_PROMPT_WARNING));
});

check("unknown eligible images are removed without losing the saturated-budget accounting", () => {
	const messages = [
		{ role: "assistant", content: [image("bad")] },
		{ role: "user", content: [image(png(1, 1))] },
	];
	const result = filterMessages(messages, { limitBytes: 1000, thresholdPercent: 80, targetPercent: 70 });
	assert.equal(result.omittedCount, 1);
	assert.equal(result.remainingBytes, 3);
	assert(result.warnings.includes(UNKNOWN_IMAGE_WARNING));
	assert.deepEqual(result.messages[1].content[0], image(png(1, 1)));
});

check("force for an observed HTTP 400 bypasses the threshold but not target/protection", () => {
	const messages = [
		{ role: "assistant", content: [image(png(10, 10))] },
		{ role: "assistant", content: [image(png(10, 10))] },
		{ role: "user", content: "current" },
	];
	const result = filterMessages(
		messages,
		{ limitBytes: 1000, thresholdPercent: 90, targetPercent: 50 },
		{ force: true, reportedLimitBytes: 1000 },
	);
	assert.equal(result.triggered, true);
	assert.equal(result.omittedCount, 1);
	assert.equal(result.remainingBytes, 300);
});

check("media HTTP-400 matching is specific and reports byte limits", () => {
	assert.deepEqual(isMediaLimitError("HTTP 400: bad request"), { matched: false });
	assert.deepEqual(isMediaLimitError("HTTP 400: image decoding failed"), { matched: false });
	assert.deepEqual(isMediaLimitError("HTTP 400: image not found"), { matched: false });
	assert.deepEqual(isMediaLimitError("HTTP 400: image count limit reached"), { matched: false });
	assert.deepEqual(isMediaLimitError("HTTP 400: image token limit reached"), { matched: false });
	assert.deepEqual(isMediaLimitError("HTTP 400: image exceeds 256 MiB limit"), {
		matched: true,
		reportedLimitBytes: 268435456,
	});
	assert.deepEqual(isMediaLimitError("HTTP 400: media attachment maximum 1 GiB"), {
		matched: true,
		reportedLimitBytes: 1073741824,
	});
	assert.deepEqual(isMediaLimitError("HTTP 400: PNG too large"), { matched: true });
	assert.equal(isMediaLimitError("HTTP 400: image size 300 MiB exceeds limit 256 MiB").reportedLimitBytes, 268435456);
	assert.equal(isMediaLimitError("image exceeds 1024 bytes").reportedLimitBytes, 1024);
	assert.deepEqual(
		isMediaLimitError("HTTP 400: total decoded media bytes (300000000) exceeds 268435456-byte per-request limit"),
		{ matched: true, reportedLimitBytes: 268435456 },
	);
});

check("a server-reported limit cannot weaken the configured upper bound", () => {
	const messages = [
		{ role: "assistant", content: [image(png(20, 20))] },
		{ role: "user", content: "current" },
	];
	const result = filterMessages(
		messages,
		{ limitBytes: 1000, thresholdPercent: 80, targetPercent: 70 },
		{ force: true, reportedLimitBytes: 5000 },
	);
	assert.equal(result.limitBytes, 1000);
	assert.equal(result.changed, true);
});

check("target is kept below the cleanup threshold", () => {
	const config = parseConfig({ limitBytes: 1000, thresholdPercent: 60, targetPercent: 80 }, {});
	assert(config.targetPercent < config.thresholdPercent);
});

check("config defaults, file values, environment overrides, and invalid values", () => {
	const dir = mkdtempSync(join(tmpdir(), "session-media-guard-"));
	try {
		assert.deepEqual(readConfig(dir, {}), {
			limitBytes: DEFAULT_LIMIT_BYTES,
			thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
			targetPercent: DEFAULT_TARGET_PERCENT,
		});
		const file = join(dir, ".session-media-guard.json");
		writeFileSync(file, JSON.stringify({ limitBytes: 1000, thresholdPercent: 75, targetPercent: 70 }));
		assert.deepEqual(readConfig(dir, {}), { limitBytes: 1000, thresholdPercent: 75, targetPercent: 70 });
		assert.deepEqual(readConfig(dir, {
			PI_SESSION_MEDIA_GUARD_LIMIT_BYTES: "2000",
			PI_SESSION_MEDIA_GUARD_THRESHOLD_PERCENT: "60",
			PI_SESSION_MEDIA_GUARD_TARGET_PERCENT: "55",
		}), { limitBytes: 2000, thresholdPercent: 60, targetPercent: 55 });
		const envKey = "PI_SESSION_MEDIA_GUARD_LIMIT_BYTES";
		const previousEnv = process.env[envKey];
		try {
			process.env[envKey] = "3000";
			assert.equal(readConfig(dir).limitBytes, 3000);
		} finally {
			if (previousEnv === undefined) delete process.env[envKey];
			else process.env[envKey] = previousEnv;
		}
		assert.deepEqual(readConfig(dir, {
			PI_SESSION_MEDIA_GUARD_LIMIT_BYTES: "bad",
			PI_SESSION_MEDIA_GUARD_THRESHOLD_PERCENT: "-1",
			PI_SESSION_MEDIA_GUARD_TARGET_PERCENT: "101",
		}), { limitBytes: 1000, thresholdPercent: 75, targetPercent: 70 });
		writeFileSync(file, "{not json");
		assert.deepEqual(readConfig(dir, { PI_SESSION_MEDIA_GUARD_LIMIT_BYTES: "2000" }), {
			limitBytes: 2000,
			thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
			targetPercent: DEFAULT_TARGET_PERCENT,
		});
		writeFileSync(file, JSON.stringify({ limitBytes: 0, thresholdPercent: 101, targetPercent: -2 }));
		assert.deepEqual(readConfig(dir, {}), {
			limitBytes: DEFAULT_LIMIT_BYTES,
			thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
			targetPercent: DEFAULT_TARGET_PERCENT,
		});
		assert.deepEqual(parseConfig(null, {}), {
			limitBytes: DEFAULT_LIMIT_BYTES,
			thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
			targetPercent: DEFAULT_TARGET_PERCENT,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const failed = results.filter(([status]) => status === "FAIL");
if (failed.length) process.exit(1);
