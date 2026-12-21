/**
 * injection-guard: режимы и настройки из .injection-guard.json в CWD.
 * Перенесено из index.ts без изменения поведения.
 */
import * as path from "node:path";
import { readJson } from "../json-store.ts";
import type { RedactScope } from "./redact.ts";

export type Mode = "off" | "label" | "strict";
export const DEFAULT_MODE: Mode = "label";

export function validMode(v: unknown): Mode {
	return v === "off" || v === "label" || v === "strict" ? v : DEFAULT_MODE;
}

/** Glob полного пути: `*` пересекает `/`, якорь `^...$`. НЕ то же самое, что
 *  text-guard/config.ts (там суффикс пути и `**`): унификация — только с
 *  baseline-тестами на реальных конфигах. */
export function globToRegExp(glob: string): RegExp {
	return new RegExp("^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");
}

export type Config = {
	untrusted: RegExp[];
	trusted: RegExp[];
	secretPaths: RegExp[];
	redact: RedactScope;
	redactAllow: RegExp[];
};

export function emptyConfig(): Config {
	return { untrusted: [], trusted: [], secretPaths: [], redact: "bash", redactAllow: [] };
}

export function readConfig(cwd: string): Config {
	const parsed = readJson<Record<string, unknown>>(path.join(cwd, ".injection-guard.json"));
	if (!parsed) return emptyConfig();
	const list = (v: unknown): RegExp[] =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map(globToRegExp) : [];
	return {
		untrusted: list(parsed.untrusted),
		trusted: list(parsed.trusted),
		secretPaths: list(parsed.secretPaths),
		redact: parsed.redact === "off" || parsed.redact === "all" ? parsed.redact : "bash",
		redactAllow: list(parsed.redactAllow),
	};
}
