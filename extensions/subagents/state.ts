/**
 * Общее изменяемое состояние родительской стороны subagents (один процесс pi =
 * одна родительская сессия). Accessor'ы, а не экспортируемые `let`: модули
 * (spawn/completion/render/orphans/index) читают и пишут одно и то же состояние,
 * не импортируя index.ts (цикл без сайд-эффектов).
 */
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BackendId, MuxBackend, RunningSubagent } from "./types.ts";
import { createTmuxBackend } from "./tmux-backend.ts";
import { createHeadlessBackend } from "./headless-backend.ts";
import type { SubagentsConfig } from "./config.ts";

let latestCtx: ExtensionContext | undefined;
let configRef: SubagentsConfig | undefined;
const backends = new Map<BackendId, MuxBackend>();
let piRef: ExtensionAPI | undefined;

export function getCtx(): ExtensionContext | undefined {
	return latestCtx;
}
export function setCtx(ctx: ExtensionContext): void {
	latestCtx = ctx;
}

export function getConfig(): SubagentsConfig | undefined {
	return configRef;
}
export function setConfig(config: SubagentsConfig | undefined): void {
	configRef = config;
}

export function getPi(): ExtensionAPI | undefined {
	return piRef;
}
export function setPi(pi: ExtensionAPI): void {
	piRef = pi;
}

export function getBackend(id: BackendId): MuxBackend {
	let b = backends.get(id);
	if (!b) {
		b = id === "tmux" ? createTmuxBackend() : createHeadlessBackend();
		backends.set(id, b);
	}
	return b;
}

/**
 * Default backend for the current config/env: `surface` policy decides —
 * auto = tmux when pi runs inside tmux, headless otherwise.
 */
export function ensureBackend(): MuxBackend {
	const surface = configRef?.surface ?? "auto";
	if (surface === "headless") return getBackend("headless");
	if (surface === "tmux") return getBackend("tmux");
	return getBackend(process.env.TMUX ? "tmux" : "headless");
}

/**
 * Работа субагентов должна переживать /reload (включили другое расширение,
 * поправили этот же код): jiti вычисляет модуль заново, поэтому карта живёт на
 * globalThis и новый экземпляр расширения продолжает опекать те же панели.
 * Без этого reload ронял панели (см. closesSurfacesOnShutdown) и терял агентов.
 */
const RUNNING_KEY = Symbol.for("pi.subagents.running");
export const running: Map<string, RunningSubagent> =
	((globalThis as unknown as Record<symbol, Map<string, RunningSubagent> | undefined>)[RUNNING_KEY] ??= new Map<string, RunningSubagent>());

/** Каталог артефактов текущей сессии (следы/скрипты/снимки детей). */
export function artifactDir(): string | undefined {
	const sm = latestCtx?.sessionManager;
	if (!sm) return undefined;
	const dir = sm.getSessionDir();
	const id = sm.getSessionId();
	if (!dir || !id) return undefined;
	return join(dir, "artifacts", id);
}
