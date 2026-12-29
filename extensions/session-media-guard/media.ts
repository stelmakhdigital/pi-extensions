import { readFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_LIMIT_BYTES = 268435456;
export const DEFAULT_THRESHOLD_PERCENT = 80;
export const DEFAULT_TARGET_PERCENT = 72.5;
export const CONFIG_FILENAME = ".session-media-guard.json";
export const IMAGE_OMITTED_MARKER = "[image omitted from model context]";
export const SATURATED_BUDGET = Number.MAX_SAFE_INTEGER;

export const UNKNOWN_IMAGE_WARNING =
	"session-media-guard: unknown or corrupt image; using a conservative RGB budget";
export const CURRENT_PROMPT_WARNING =
	"session-media-guard: current prompt images exceed the effective media limit; reduce attachments";

export type ImageFormat = "png" | "jpeg" | "unknown";

export interface ImageMeasurement {
	/** RGB budget in bytes, or a saturated conservative budget when unknown. */
	bytes: number;
	format: ImageFormat;
	/** True when the binary header could not provide an exact RGB budget. */
	estimated: boolean;
	width?: number;
	height?: number;
}

export interface ImageLocation {
	messageIndex: number;
	contentIndex: number;
	measurement: ImageMeasurement;
}

export interface MediaMeasurement {
	images: ImageLocation[];
	totalBytes: number;
	unknownCount: number;
}

export interface MediaGuardConfig {
	limitBytes: number;
	thresholdPercent: number;
	targetPercent: number;
}

export interface FilterOptions {
	protectedMessageIndexes?: readonly number[];
	/** Disable the built-in last-user fallback when the caller computed protection. */
	protectFallback?: boolean;
	/** An observed media HTTP-400 error bypasses the threshold check. */
	force?: boolean;
	/** Limit reported by the matched assistant errorMessage, when available. */
	reportedLimitBytes?: number;
}

export interface FilterResult {
	messages: any[];
	omitted: ImageLocation[];
	omittedCount: number;
	remainingBytes: number;
	changed: boolean;
	warnings: string[];
	currentPromptExceeded: boolean;
	totalBytes: number;
	targetBytes: number;
	limitBytes: number;
	thresholdBytes: number;
	triggered: boolean;
	protectedMessageIndexes: number[];
	measurement: MediaMeasurement;
}

export interface MediaLimitError {
	matched: boolean;
	reportedLimitBytes?: number;
}

type Dimensions = { width: number; height: number };
type Env = Record<string, string | undefined>;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_SOF_MARKERS = new Set([
	0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
	0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function unknownMeasurement(estimate = 0): ImageMeasurement {
	const estimatedBytes = Number.isFinite(estimate) ? estimate : 0;
	const bytes = estimatedBytes > SATURATED_BUDGET
		? SATURATED_BUDGET
		: Math.max(SATURATED_BUDGET, estimatedBytes);
	return { bytes, format: "unknown", estimated: true };
}

function knownMeasurement(format: "png" | "jpeg", width: number, height: number): ImageMeasurement {
	const bytes = width * height * 3;
	if (!Number.isSafeInteger(bytes) || bytes <= 0) {
		return { bytes: SATURATED_BUDGET, format, estimated: true, width, height };
	}
	return { bytes, format, estimated: false, width, height };
}

/** Return the base64 payload without interpreting its contents as an image. */
function base64Payload(data: unknown): string {
	if (typeof data !== "string") return "";
	let text = data.trim();
	if (/^data:/i.test(text)) {
		const match = /^data:[^,]*;base64,/i.exec(text);
		if (!match) return "";
		text = text.slice(match[0].length);
	}
	return text.replace(/\s+/g, "");
}

function base64Estimate(text: string): number {
	const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((text.length * 3) / 4) - padding);
}

function decodeBase64(text: string): Buffer | null {
	if (!text || text.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
	const padding = text.indexOf("=");
	if (padding >= 0 && text.length % 4 !== 0) return null;
	return Buffer.from(text, "base64");
}

function parsePng(data: Buffer): Dimensions | null {
	if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
	if (data.readUInt32BE(8) !== 13 || data.toString("ascii", 12, 16) !== "IHDR") return null;
	const width = data.readUInt32BE(16);
	const height = data.readUInt32BE(20);
	return width > 0 && height > 0 ? { width, height } : null;
}

function parseJpeg(data: Buffer): Dimensions | null {
	if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
	let offset = 2;
	while (offset < data.length) {
		if (data[offset] !== 0xff) return null;
		while (offset < data.length && data[offset] === 0xff) offset++;
		if (offset >= data.length) return null;
		const marker = data[offset++];
		if (marker === 0xd9 || marker === 0xda) return null;
		if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (offset + 2 > data.length) return null;
		const length = data.readUInt16BE(offset);
		if (length < 2 || offset + length > data.length) return null;
		if (JPEG_SOF_MARKERS.has(marker)) {
			if (length < 8) return null;
			const height = data.readUInt16BE(offset + 3);
			const width = data.readUInt16BE(offset + 5);
			return width > 0 && height > 0 ? { width, height } : null;
		}
		offset += length;
	}
	return null;
}

function declaredFormat(image: unknown): "png" | "jpeg" | "unknown" | undefined {
	if (!image || typeof image !== "object") return undefined;
	const mime = (image as { mimeType?: unknown }).mimeType;
	if (typeof mime !== "string" || !mime.trim()) return undefined;
	const normalized = mime.split(";", 1)[0].trim().toLowerCase();
	if (["image/png", "image/x-png"].includes(normalized)) return "png";
	if (["image/jpeg", "image/jpg", "image/pjpeg"].includes(normalized)) return "jpeg";
	return "unknown";
}

/** Measure one Pi image block from its binary header, never from base64 length. */
export function measureImage(image: unknown): ImageMeasurement {
	const data = image && typeof image === "object" ? (image as { data?: unknown }).data : undefined;
	const payload = base64Payload(data);
	const estimate = base64Estimate(payload);
	const decoded = decodeBase64(payload);
	if (!decoded) return unknownMeasurement(estimate);
	const declared = declaredFormat(image);
	if (declared === "unknown") return unknownMeasurement(estimate);
	const png = parsePng(decoded);
	const jpeg = parseJpeg(decoded);
	const actual = png ? "png" : jpeg ? "jpeg" : undefined;
	// A mismatched declared format is not allowed to produce an optimistic
	// exact budget. Missing MIME metadata falls back to binary detection.
	if (declared && actual !== declared) return unknownMeasurement(estimate);
	if (png && actual === "png") return knownMeasurement("png", png.width, png.height);
	if (jpeg && actual === "jpeg") return knownMeasurement("jpeg", jpeg.width, jpeg.height);
	// The saturated value prevents an unknown image from making the total
	// smaller than either its base64 estimate or another unknown image.
	return unknownMeasurement(estimate);
}

function contentBlocks(message: unknown): any[] | null {
	if (!message || typeof message !== "object") return null;
	const content = (message as { content?: unknown }).content;
	return Array.isArray(content) ? content : null;
}

function isImageBlock(block: unknown): boolean {
	return !!block && typeof block === "object" && (block as { type?: unknown }).type === "image";
}

function sumBudgets(measurements: readonly ImageMeasurement[]): number {
	let total = 0;
	for (const measurement of measurements) {
		const bytes = measurement.bytes;
		if (!Number.isSafeInteger(bytes) || bytes < 0 || total > SATURATED_BUDGET - bytes) {
			return SATURATED_BUDGET;
		}
		total += bytes;
	}
	return total;
}

/** Measure images in message/content order, including duplicate blocks independently. */
export function measureMessages(messages: readonly any[]): MediaMeasurement {
	const images: ImageLocation[] = [];
	let unknownCount = 0;
	if (!Array.isArray(messages)) return { images, totalBytes: 0, unknownCount };
	for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
		const blocks = contentBlocks(messages[messageIndex]);
		if (!blocks) continue;
		for (let contentIndex = 0; contentIndex < blocks.length; contentIndex++) {
			if (!isImageBlock(blocks[contentIndex])) continue;
			const measurement = measureImage(blocks[contentIndex]);
			images.push({ messageIndex, contentIndex, measurement });
			if (measurement.estimated) unknownCount++;
		}
	}
	return { images, totalBytes: sumBudgets(images.map((image) => image.measurement)), unknownCount };
}

function validLimit(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validPercent(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100;
}

function envNumber(value: string | undefined): number {
	if (typeof value !== "string" || !value.trim()) return Number.NaN;
	return Number(value);
}

/** Parse file values first, then apply valid environment overrides. */
export function parseConfig(fileValues: unknown = {}, env: Env = {}): MediaGuardConfig {
	const file = fileValues && typeof fileValues === "object" && !Array.isArray(fileValues)
		? fileValues as Record<string, unknown>
		: {};
	let limitBytes = validLimit(file.limitBytes) ? file.limitBytes : DEFAULT_LIMIT_BYTES;
	let thresholdPercent = validPercent(file.thresholdPercent) ? file.thresholdPercent : DEFAULT_THRESHOLD_PERCENT;
	let targetPercent = validPercent(file.targetPercent) ? file.targetPercent : DEFAULT_TARGET_PERCENT;

	const envLimit = envNumber(env.PI_SESSION_MEDIA_GUARD_LIMIT_BYTES);
	if (validLimit(envLimit)) limitBytes = envLimit;
	const envThreshold = envNumber(env.PI_SESSION_MEDIA_GUARD_THRESHOLD_PERCENT);
	if (validPercent(envThreshold)) thresholdPercent = envThreshold;
	const envTarget = envNumber(env.PI_SESSION_MEDIA_GUARD_TARGET_PERCENT);
	if (validPercent(envTarget)) targetPercent = envTarget;
	// A target at or above the cleanup threshold can make the cleanup loop
	// stop before removing anything. Keep a reserve even for unusual configs.
	if (targetPercent >= thresholdPercent) {
		targetPercent = Math.min(DEFAULT_TARGET_PERCENT, thresholdPercent * 0.9);
	}
	return { limitBytes, thresholdPercent, targetPercent };
}

/** Read .session-media-guard.json from cwd; malformed files are ignored. */
export function readConfig(cwd: string, env: Env = process.env): MediaGuardConfig {
	let values: unknown = {};
	try {
		values = JSON.parse(readFileSync(join(cwd, CONFIG_FILENAME), "utf8"));
	} catch {
		// A missing or malformed optional file leaves the defaults in place.
	}
	return parseConfig(values, env);
}

function roleOf(message: unknown): unknown {
	return message && typeof message === "object" ? (message as { role?: unknown }).role : undefined;
}

function isCustomMessage(message: unknown): boolean {
	if (!message || typeof message !== "object") return false;
	const value = message as { role?: unknown; type?: unknown };
	return value.role === "custom" || value.type === "custom_message";
}

function validReportedLimit(value: unknown): value is number {
	return validLimit(value);
}

function byteCandidates(text: string): Array<{ value: number; index: number; length: number }> {
	const candidates: Array<{ value: number; index: number; length: number }> = [];
	const units: Record<string, number> = {
		b: 1, byte: 1, bytes: 1,
		kb: 1000, mb: 1000 ** 2, gb: 1000 ** 3, tb: 1000 ** 4,
		kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4,
	};
	const amount = /(\d[\d,_]*(?:\.\d+)?)\s*-?\s*(bytes?|b|kib|mib|gib|tib|kb|mb|gb|tb)\b/gi;
	for (const match of text.matchAll(amount)) {
		const value = Number(match[1].replace(/[_,]/g, "")) * units[match[2].toLowerCase()];
		if (Number.isSafeInteger(value) && value > 0) {
			candidates.push({ value, index: match.index ?? 0, length: match[0].length });
		}
	}
	return candidates;
}

function reportedLimit(text: string): number | undefined {
	const candidates = byteCandidates(text);
	if (candidates.length) {
		let best = candidates[0];
		let bestScore = Number.POSITIVE_INFINITY;
		for (const candidate of candidates) {
			const before = text.slice(Math.max(0, candidate.index - 100), candidate.index);
			const after = text.slice(candidate.index + candidate.length, candidate.index + candidate.length + 100);
			const explicitLimit = /(?:limitBytes|limit_bytes|limit|maximum|max|allowed|up to|threshold)\s*(?:of\s*)?[:=]?\s*$/i.test(before)
				|| /^\s*(?:limit|maximum|max|allowed|threshold)\b/i.test(after);
			const exceeded = /exceed|too (?:large|big)/i.test(before)
				|| /^\s*(?:exceed|too (?:large|big))/i.test(after);
			const score = explicitLimit ? 0 : exceeded ? 1 : 2;
			if (score < bestScore) {
				best = candidate;
				bestScore = score;
			}
		}
		return best.value;
	}
	// Also accept an explicit unitless limit=... / limit of ... form, but not
	// an arbitrary number elsewhere in a provider error.
	const unitless = /(?:limitBytes|limit_bytes|limit|maximum|max)\s*(?:of\s*)?[:=]?\s*(\d[\d,]*)\s*(?![A-Za-z])/i.exec(text);
	if (!unitless) return undefined;
	const value = Number(unitless[1].replace(/,/g, ""));
	return validReportedLimit(value) ? value : undefined;
}

/** Match only media-specific size/limit errors; callers supply assistant.errorMessage. */
export function isMediaLimitError(text: unknown): MediaLimitError {
	if (typeof text !== "string" || !text.trim()) return { matched: false };
	const media = /\b(?:images?|img|media|photos?|pictures?|attachments?|png|jpe?g)\b/i.test(text);
	const size = /too (?:large|big)|exceed|oversiz|larger than|above (?:the )?(?:limit|max)|maximum|max|limit|up to/i.test(text);
	if (!media || !size) return { matched: false };
	const sizeEvidence = /too (?:large|big)|exceed|oversiz|larger than|bytes?|kib|mib|gib|tib|kb|mb|gb|tb|size|limitBytes/i.test(text);
	const nonSizeLimit = /\b(?:count|number|tokens?|requests?|resolution|dimensions|width|height)\b/i.test(text);
	if (!sizeEvidence && nonSizeLimit) return { matched: false };
	const limit = reportedLimit(text);
	return limit === undefined ? { matched: true } : { matched: true, reportedLimitBytes: limit };
}

function thresholdBytes(limit: number, percent: number): number {
	return Math.min(SATURATED_BUDGET, Math.ceil(limit * (percent / 100)));
}

function targetBytes(limit: number, percent: number): number {
	return Math.min(SATURATED_BUDGET, Math.floor(limit * (percent / 100)));
}

/**
 * Return a temporary filtered copy. The input messages and their content arrays
 * are never mutated; each omitted image becomes one exact text marker block.
 */
export function filterMessages(
	messages: any[],
	config: Partial<MediaGuardConfig> | undefined,
	options: FilterOptions = {},
): FilterResult {
	const cfg = parseConfig(config ?? {}, {});
	const measurement = measureMessages(messages);
	const protectedIndexes = new Set<number>();
	for (const index of options.protectedMessageIndexes ?? []) {
		if (Number.isSafeInteger(index) && index >= 0 && index < messages.length) protectedIndexes.add(index);
	}

	const currentIndexes = new Set(protectedIndexes);
	if (options.protectFallback !== false) {
		let lastUser = -1;
		for (let index = messages.length - 1; index >= 0; index--) {
			if (roleOf(messages[index]) === "user") {
				lastUser = index;
				break;
			}
		}
		if (lastUser >= 0) {
			currentIndexes.add(lastUser);
			protectedIndexes.add(lastUser);
		}
		// A custom message appended after the prompt is protected too. Protect a
		// trailing run rather than silently dropping an extension's injected image.
		for (let index = messages.length - 1; index >= 0 && isCustomMessage(messages[index]); index--) {
			currentIndexes.add(index);
			protectedIndexes.add(index);
		}
	}

	const currentBytes = sumBudgets(measurement.images
		.filter((image) => currentIndexes.has(image.messageIndex))
		.map((image) => image.measurement));
	const reportedLimit = validReportedLimit(options.reportedLimitBytes) ? options.reportedLimitBytes : undefined;
	// The configured limit is an upper bound too: a larger server-reported
	// value must never weaken the local protection.
	const limitBytes = reportedLimit === undefined
		? cfg.limitBytes
		: Math.min(cfg.limitBytes, reportedLimit);
	const currentPromptExceeded = currentIndexes.size > 0 && currentBytes > limitBytes;
	const threshold = thresholdBytes(limitBytes, cfg.thresholdPercent);
	const target = targetBytes(limitBytes, cfg.targetPercent);
	const triggered = options.force === true || measurement.totalBytes >= threshold;
	const retained = measurement.images.map(() => true);
	const omitted: ImageLocation[] = [];
	let remainingBytes = measurement.totalBytes;

	if (triggered) {
		for (let index = 0; index < measurement.images.length && remainingBytes > target; index++) {
			const location = measurement.images[index];
			if (protectedIndexes.has(location.messageIndex)) continue;
			retained[index] = false;
			omitted.push(location);
			remainingBytes = sumBudgets(measurement.images
				.filter((_, retainedIndex) => retained[retainedIndex])
				.map((image) => image.measurement));
		}
	}

	let filtered = messages;
	if (omitted.length) {
		const byMessage = new Map<number, Set<number>>();
		for (const location of omitted) {
			const indexes = byMessage.get(location.messageIndex) ?? new Set<number>();
			indexes.add(location.contentIndex);
			byMessage.set(location.messageIndex, indexes);
		}
		filtered = messages.map((message, messageIndex) => {
			const indexes = byMessage.get(messageIndex);
			const blocks = contentBlocks(message);
			if (!indexes || !blocks) return message;
			const content = blocks.slice();
			for (const contentIndex of indexes) {
				content[contentIndex] = { type: "text", text: IMAGE_OMITTED_MARKER };
			}
			return { ...message, content };
		});
	}

	const warnings: string[] = [];
	if (measurement.unknownCount > 0) warnings.push(UNKNOWN_IMAGE_WARNING);
	if (currentPromptExceeded) warnings.push(CURRENT_PROMPT_WARNING);
	return {
		messages: filtered,
		omitted,
		omittedCount: omitted.length,
		remainingBytes,
		changed: omitted.length > 0,
		warnings,
		currentPromptExceeded,
		totalBytes: measurement.totalBytes,
		targetBytes: target,
		limitBytes,
		thresholdBytes: threshold,
		triggered,
		protectedMessageIndexes: [...protectedIndexes].sort((a, b) => a - b),
		measurement,
	};
}
