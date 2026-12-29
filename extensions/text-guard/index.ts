import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { IS_SUBAGENT, loadGuard, saveGuard, shouldResetGuards } from "../guard-state.ts";
import { isYolo, onYoloChange } from "../yolo-mode.ts";
import { ALL_CATEGORIES, DEFAULT_MODE, STYLE_SECTION, isSkipped, readConfig, scopeForPath, type Config, type Mode } from "./config.ts";
import { extractBashFragments } from "./bashfrag.ts";
import { blockReason, describeHits, scanScope, stripSymbols } from "./scan.ts";

// Re-export: тесты (test/text-guard-smoke.test.mjs) импортируют lineOf напрямую из index.ts.
export { lineOf } from "./scan.ts";

/**
 * text-guard: контроль текста, который пишет модель (документация, комментарии,
 * коммиты, чат) — без эмодзи, стрелок, чек-маркеров, слов-маркеров ИИ-стиля и
 * «умных названий». Цель — понятный краткий человеческий текст.
 *
 * Три уровня:
 * - Профилактика: before_agent_start добавляет в системный промпт секцию
 *   <writing-style> (краткие правила стиля) — снимает большую часть проблем
 *   до того, как текст написан.
 * - Контроль записи: tool_call для write/edit/bash. Текст, уходящий в файлы
 *   (write.content, edit.newText, heredoc/echo в bash, git commit -m),
 *   сканируется; в strict-режиме вызов блокируется с конкретной причиной
 *   (модель переписывает сама); механически исправимое (эмодзи/стрелки) при
 *   включённом автофиксе правится мутацией event.input in place.
 * - Мониторинг чата: message_end считает маркеры в ответах модели (блокировать
 *   текст чата нельзя), счётчик — в бейдже и /text-guard:stats.
 *
 * Режимы: off / warn (по умолчанию) / strict. Персистентны через guard-state.
 * RU+EN списки слов с самого старта; настройка — .text-guard.json в CWD.
 *
 * Сознательные компромиссы (см. README):
 * - В коде сканируем только комментарии (эвристика по началу строки: //, /*, #),
 *   содержимое строк внутри кода не трогаем — строки vs комментарии надёжно
 *   не различить простыми средствами, поэтому allow/skip-глобы путей.
 * - Переписывание текста через LLM не делаем: блок с конкретной причиной
 *   дешевле и детерминированнее.
 */

// Ключ с пробелом в начале: футер сортирует статусы по алфавиту, бейдж не
// обрезается (см. аналогичный комментарий в bash-guard/dir-guard).
const STATUS_KEY = " z-text-guard"; // "z-": бейдж после иконок graft/другие расширения

const _isSubagent = IS_SUBAGENT;

function fnv(s: string): string {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(36);
}

function validMode(v: unknown): Mode {
	return v === "off" || v === "warn" || v === "strict" ? v : DEFAULT_MODE;
}

export default function (pi: ExtensionAPI) {
	// Состояние персистентно: <agentDir>/guard-state.json (переживает /reload и
	// продолжение pi -c; новая сессия pi стартует с дефолтом warn). В субагентах
	// файл сознательно не читается — fail-safe: strict, автофикс выключен.
	let mode: Mode = _isSubagent ? "strict" : validMode(loadGuard("text-guard").mode);
	let autofix = _isSubagent ? false : Boolean(loadGuard("text-guard").autofix);

	let cfg: Config = { allow: [], skip: [], words: [], ignore: new Set(), categories: new Set(ALL_CATEGORIES) };
	let ready = false;
	// yolo даёт «off» поверх сохранённого режима; проверяется в хендлере, тогда
	// `/yolo` работает и на включение, и на возврат контроля (extensions/yolo).
	const effectiveMode = (): Mode => (isYolo() ? "off" : mode);
	let lastCtx: ExtensionContext | undefined;

	// Статистика срабатываний за сессию (для /text-guard:stats и бейджа).
	const stats = { tool: 0, chat: 0, byCategory: {} as Record<string, number>, byToken: {} as Record<string, number> };
	let lastNotifyAt = 0;
	const NOTIFY_THROTTLE_MS = 15_000;

	// Защита от петли «блок → переписать → блок»: сигнатура текста, заблокированная
	// дважды за окно, пропускается с одноразовым предупреждением пользователю.
	const LOOP_WINDOW_MS = 5 * 60_000;
	const blockMemory = new Map<string, { count: number; at: number }>();
	const passedLoops = new Set<string>();

	function ensureReady(ctx: ExtensionContext): void {
		if (ready) return;
		cfg = readConfig(ctx.cwd || process.cwd(), ctx);
		ready = true;
	}

	function countHits(hits: Hit[], kind: "tool" | "chat"): void {
		if (kind === "tool") stats.tool += hits.length;
		else stats.chat += hits.length;
		for (const h of hits) {
			stats.byCategory[h.category] = (stats.byCategory[h.category] ?? 0) + 1;
			const tok = h.token.toLowerCase();
			stats.byToken[tok] = (stats.byToken[tok] ?? 0) + 1;
		}
	}

	function badge(ctx: ExtensionContext): string {
		if (isYolo()) return "";
		const { theme } = ctx.ui;
		if (mode === "off") return theme.bg("toolErrorBg", theme.bold(theme.fg("error", " ⚠ TG OFF ")));
		if (mode === "strict") return theme.bg("toolErrorBg", theme.bold(theme.fg("error", " ⚠ TG STRICT ")));
		if (stats.chat > 0) return theme.bg("toolErrorBg", theme.bold(theme.fg("error", ` ⚠ TG ${stats.chat} `)));
		return "";
	}

	function refreshStatus(ctx: ExtensionContext): void {
		ctx.ui.setStatus(STATUS_KEY, badge(ctx) || undefined);
	}

	function warnNotify(ctx: ExtensionContext, subject: string, hits: Hit[]): void {
		const now = Date.now();
		if (ctx.hasUI && now - lastNotifyAt >= NOTIFY_THROTTLE_MS) {
			lastNotifyAt = now;
			ctx.ui.notify(
				`text-guard (warn): в ${subject}: ${describeHits(hits, 3)}. Текст записан; проверь или настрой в .text-guard.json. Статистика: /text-guard:stats`,
				"warning",
			);
		}
	}

	/**
	 * Автофикс правит `event.input` молча: модель помнит свой исходный текст, и
	 * следующий `edit` с oldText по памяти не совпадёт (edit-fresh блокирует).
	 * О факте переписывания сообщаем хотя бы пользователю — из tool_call больше
	 * достучаться до модели нечем.
	 */
	function autofixNotify(ctx: ExtensionContext, subject: string, hits: Hit[]): void {
		if (!ctx.hasUI) return;
		ctx.ui.notify(
			`text-guard: в ${subject} убраны символы (${describeHits(hits, 3)}) — на диске текст не тот, что у модели в сообщении. При правке этого файла читай его заново.`,
			"info",
		);
	}

	/** true → пропустить вызов (модель дважды не исправила текст; дальше — тоже). */
	function loopGuard(key: string, ctx: ExtensionContext): boolean {
		if (passedLoops.has(key)) return true;
		const now = Date.now();
		const mem = blockMemory.get(key);
		if (mem && now - mem.at <= LOOP_WINDOW_MS) {
			mem.count++;
			mem.at = now;
			if (mem.count >= 3) {
				passedLoops.add(key);
				if (ctx.hasUI) {
					ctx.ui.notify("text-guard: модель дважды не смогла переписать текст — вызов пропущен с предупреждением. Проверь результат вручную.", "warning");
				}
				return true;
			}
			return false;
		}
		blockMemory.set(key, { count: 1, at: now });
		return false;
	}

	const injectStyle = (event: { systemPromptOptions: { sections: Record<string, string> } }) => {
		if (effectiveMode() === "off") return;
		event.systemPromptOptions.sections["writing-style"] = STYLE_SECTION;
	};

	const onMessageEnd = (event: { message?: { role?: string; content?: unknown } }, ctx: ExtensionContext) => {
		if (effectiveMode() === "off") return;
		ensureReady(ctx);
		const msg = event.message;
		if (!msg || msg.role !== "assistant") return;
		const content = msg.content;
		const text = Array.isArray(content)
			? content.map((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text" ? String((c as { text?: string }).text ?? "") : "")).join("\n")
			: typeof content === "string"
				? content
				: "";
		if (!text) return;
		const hits = scanScope(text, "chat", cfg);
		if (!hits.length) return;
		countHits(hits, "chat");
		refreshStatus(ctx); // бейдж с количеством находок в чате
	};

	const onToolCall = async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
		if (effectiveMode() === "off") return;
		ensureReady(ctx);

		if (isToolCallEventType("write", event)) {
			const p = String(event.input.path ?? "");
			const content = String(event.input.content ?? "");
			if (!content.trim() || isSkipped(p, cfg)) return;
			const hits = scanScope(content, scopeForPath(p), cfg);
			if (!hits.length) return;
			countHits(hits, "tool");
			const subject = `файле ${p}`;
			if (mode === "warn") {
				warnNotify(ctx, subject, hits);
				return;
			}
			if (autofix && hits.every((h) => h.category === "symbols")) {
				event.input.content = stripSymbols(content); // механическая чистка in place
				autofixNotify(ctx, `файле ${p}`, hits);
				return;
			}
			if (loopGuard(`write:${p}:${fnv(content)}`, ctx)) return;
			return { block: true, reason: blockReason(subject, hits) };
		}

		if (isToolCallEventType("edit", event)) {
			const p = String(event.input.path ?? "");
			if (isSkipped(p, cfg)) return;
			const scope = scopeForPath(p);
			const edits: Array<{ oldText?: string; newText?: string }> = Array.isArray(event.input.edits) ? event.input.edits : [];
			const perEdit: Hit[][] = [];
			const all: Hit[] = [];
			for (const e of edits) {
				// Скан только нового текста: oldText — существующее содержимое.
				const hits = String(e?.newText ?? "").trim() ? scanScope(String(e.newText), scope, cfg) : [];
				perEdit.push(hits);
				all.push(...hits);
			}
			if (!all.length) return;
			countHits(all, "tool");
			const subject = `изменении файла ${p}`;
			if (mode === "warn") {
				warnNotify(ctx, subject, all);
				return;
			}
			if (autofix && all.every((h) => h.category === "symbols")) {
				edits.forEach((e, i) => {
					if (perEdit[i].length) e.newText = stripSymbols(String(e.newText));
				});
				autofixNotify(ctx, `изменении файла ${p}`, all);
				return;
			}
			if (loopGuard(`edit:${p}:${fnv(all.map((h) => h.token + ":" + h.line).join("|"))}`, ctx)) return;
			return { block: true, reason: blockReason(subject, all) };
		}

		if (isToolCallEventType("bash", event)) {
			const command = String(event.input.command ?? "");
			if (!command.trim()) return;
			const frags = extractBashFragments(command);
			const all: Hit[] = [];
			for (const f of frags) all.push(...scanScope(f.text, f.scope, cfg));
			if (!all.length) return;
			countHits(all, "tool");
			const subject = frags.map((f) => f.what).join(", ") || "bash-команде";
			if (mode === "warn") {
				warnNotify(ctx, subject, all);
				return;
			}
			if (autofix && all.every((h) => h.category === "symbols")) {
				event.input.command = stripSymbols(command); // символы в команде — всегда текст
				return;
			}
			if (loopGuard(`bash:${fnv(command)}`, ctx)) return;
			return { block: true, reason: blockReason(subject, all) };
		}
	};

	if (_isSubagent) {
		// Режим субагента: те же проверки, strict по умолчанию, без UI и команд.
		pi.on("before_agent_start", injectStyle);
		pi.on("tool_call", onToolCall);
		pi.on("message_end", onMessageEnd);
		return;
	}

	// Режим главной сессии.
	pi.registerFlag("text-guard-strict", {
		description: "Запустить сессию в режиме strict (блокировка записи текста с маркерами ИИ-стиля).",
		type: "boolean",
		default: false,
	});

	pi.registerFlag("text-guard-off", {
		description: "Запустить сессию с выключенным text-guard.",
		type: "boolean",
		default: false,
	});

	pi.on("session_start", async (event, ctx) => {
		lastCtx = ctx;
		// Смена сессии внутри процесса может сменить cwd — конфиг-файл проекта
		// перечитаем на первом же вызове (ensureReady).
		ready = false;
		// Новая сессия → дефолт (warn, автофикс выкл) + persist; продолжение
		// (pi -c / --session / resume / reload / fork) → сохранённое состояние.
		if (shouldResetGuards(event, ctx as unknown as Parameters<typeof shouldResetGuards>[1])) {
			mode = DEFAULT_MODE;
			autofix = false;
			saveGuard("text-guard", { mode, autofix });
		}
		// Флаги стартового режима — на каждой новой сессии процесса (единообразно
		// с bash-guard/dir-guard), не только на startup.
		if (pi.getFlag("text-guard-off") === true && mode !== "off") {
			mode = "off";
			saveGuard("text-guard", { mode });
		} else if (pi.getFlag("text-guard-strict") === true && mode !== "strict") {
			mode = "strict";
			saveGuard("text-guard", { mode });
		}
		refreshStatus(ctx);
	});

	// Бейдж TG STRICT/TG OFF не должен висеть, когда режим сняли командой /yolo.
	onYoloChange(() => {
		if (lastCtx) refreshStatus(lastCtx);
	});

	pi.registerCommand("text-guard", {
		description: "Переключить text-guard: off → warn → strict (контроль стиля текста модели).",
		handler: async (_args, ctx) => {
			mode = mode === "off" ? "warn" : mode === "warn" ? "strict" : "off";
			saveGuard("text-guard", { mode });
			refreshStatus(ctx);
			if (mode === "off") {
				ctx.ui.notify("text-guard ВЫКЛЮЧЕН (запомнено: переживёт /reload и pi -c; новая сессия pi стартует с warn). Снова выполни /text-guard, чтобы включить.", "warning");
			} else if (mode === "warn") {
				ctx.ui.notify("text-guard: режим warn — маркеры ИИ-стиля считаются и показываются, текст записывается без блокировки.", "info");
			} else {
				ctx.ui.notify(
					`text-guard: режим strict — запись текста с маркерами блокируется с конкретной причиной${autofix ? "; эмодзи/стрелки правятся автоматически" : ""}. /text-guard:fix — автофикс.`,
					"info",
				);
			}
		},
	});

	pi.registerCommand("text-guard:fix", {
		description: "Переключить автофикс (strict): эмодзи/стрелки/чек-маркеры убираются мутацией ввода вместо блокировки.",
		handler: async (_args, ctx) => {
			autofix = !autofix;
			saveGuard("text-guard", { autofix });
			refreshStatus(ctx);
			ctx.ui.notify(
				autofix
					? "text-guard: автофикс ВКЛЮЧЁН — эмодзи/стрелки убираются автоматически (только в strict; слова правит модель по причине блокировки)."
					: "text-guard: автофикс выключен — любое найденное маркер-совпадение блокирует запись.",
				autofix ? "info" : "warning",
			);
			if (autofix && mode !== "strict") {
				ctx.ui.notify("Автофикс действует только в режиме strict (сейчас: " + mode + ").", "warning");
			}
		},
	});

	pi.registerCommand("text-guard:stats", {
		description: "Статистика срабатываний text-guard за сессию: категории и топ маркеров.",
		handler: async (_args, ctx) => {
			const cats = Object.entries(stats.byCategory).sort((a, b) => b[1] - a[1]);
			const toks = Object.entries(stats.byToken).sort((a, b) => b[1] - a[1]).slice(0, 10);
			const lines = [
				`text-guard: режим ${mode}, автофикс ${autofix ? "вкл" : "выкл"}; срабатывания: запись ${stats.tool}, чат ${stats.chat}`,
			];
			if (cats.length) lines.push("Категории: " + cats.map(([c, n]) => `${c}=${n}`).join(", "));
			if (toks.length) lines.push("Топ маркеров: " + toks.map(([t, n]) => `«${t}»×${n}`).join(", "));
			if (!cats.length) lines.push("Маркеров пока не найдено.");
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("before_agent_start", injectStyle);
	pi.on("tool_call", onToolCall);
	pi.on("message_end", onMessageEnd);
}
