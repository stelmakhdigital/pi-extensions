import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Editor, Key, Text, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { createEditorTheme } from "../editor-theme.ts";
import { termRows, windowBySizes } from "../scroll-window.ts";

interface AskOption {
	label: string;
	value: string;
	description?: string;
}

interface DisplayOption extends AskOption {
	id: string;
	index?: number;
	isOther?: boolean;
	isSubmit?: boolean;
}

interface TextAnswer {
	type: "text";
	label: string;
	value: string;
}

interface OptionAnswer {
	type: "option";
	label: string;
	value: string;
	index: number;
}

interface OtherAnswer {
	type: "other";
	label: string;
	value: string;
}

type AskAnswer = TextAnswer | OptionAnswer | OtherAnswer;
type AskUserQuestionStatus = "answered" | "cancelled" | "unavailable";
type AskUserQuestionMode = "text" | "single-select" | "multi-select";

interface AskUserQuestionResultDetails {
	status: AskUserQuestionStatus;
	question: string;
	context?: string;
	mode: AskUserQuestionMode;
	answers: AskAnswer[];
	message?: string;
}

const OptionSchema = Type.Object({
	label: Type.String({
		description:
			"Видимая подпись варианта. Если рекомендуешь вариант, поставь его первым и добавь к подписи «(рекомендуется)».",
	}),
	value: Type.Optional(
		Type.String({
			description: "Необязательное машинное значение, которое вернётся для варианта. По умолчанию — подпись.",
		}),
	),
	description: Type.Optional(Type.String({ description: "Необязательные дополнительные детали, показываемые под вариантом." })),
});

const AskUserQuestionParams = Type.Object({
	question: Type.String({
		description: "Единственный вопрос, который нужно задать пользователю. Задавай ровно один вопрос на вызов инструмента.",
	}),
	details: Type.Optional(
		Type.String({
			description: "Необязательный дополнительный контекст или указания, показываемые под вопросом.",
		}),
	),
	options: Type.Optional(
		Type.Array(OptionSchema, {
			description:
				"Необязательные варианты ответа. Опущи или передай пустой массив для свободного текстового ввода. Когда варианты заданы, пользователь всегда может выбрать «Другое» и ввести свой ответ.",
		}),
	),
	multiSelect: Type.Optional(
		Type.Boolean({
			description: "Значение true позволяет выбрать несколько ответов на один вопрос.",
		}),
	),
});

/**
 * Починка options от дрейфа генерации (квантованные модели на длинных вложенных
 * аргументах): весь массив приходит JSON-строкой, элементы — псевдо-фрагментами
 * «label: X». Вызывается до валидации схемы; честно не чиним то, что не похоже
 * на массив/фрагмент, — пусть падает штатная ошибка.
 */
function repairOptions(value: unknown): unknown {
	if (typeof value === "string") {
		const t = value.trim();
		if (!t.startsWith("[")) return value;
		try {
			return repairOptions(JSON.parse(t));
		} catch {
			return value;
		}
	}
	if (!Array.isArray(value)) return value;
	return value.map((item) => {
		if (item && typeof item === "object") return item;
		if (typeof item !== "string") return item;
		const s = item.trim();
		if (s.startsWith("{")) {
			try {
				const p = JSON.parse(s);
				if (p && typeof p === "object") return p;
			} catch {
				/* ниже — фрагмент */
			}
		}
		const m = s.match(/^label:\s*(.+?)(?:,\s*description:\s*(.+?))?$/s);
		if (m) {
			const label = m[1].replace(/^["']|["'],?$/g, "").trim();
			if (label) {
				const description = m[2]?.replace(/^["']|["']$/g, "").trim();
				return description ? { label, description } : { label };
			}
		}
		return { label: s };
	});
}

function normalizeOptions(options: Array<{ label: string; value?: string; description?: string }> | undefined): AskOption[] {
	return (options || [])
		.map((option) => ({
			label: option.label.trim(),
			value: option.value?.trim() || option.label.trim(),
			description: option.description?.trim() || undefined,
		}))
		.filter((option) => option.label.length > 0);
}

function getOtherLabel(options: AskOption[]): string {
	return options.some((option) => option.label.toLowerCase() === "other") ? "Другое (свой ответ)" : "Другое";
}

function addWrapped(lines: string[], text: string, width: number, indent = ""): void {
	const contentWidth = Math.max(1, width - indent.length);
	for (const line of wrapTextWithAnsi(text, contentWidth)) {
		lines.push(truncateToWidth(`${indent}${line}`, width));
	}
}

/** Строки, которые pi занимает под виджеты, статус и футер — их в бюджет не пускаем. */
const RESERVED_ROWS = 4;
/** Минимум строк под список после подрезки шапки: вариант + две подсказки прокрутки. */
const MIN_LIST_ROWS = 3;

/** Шаг PgUp/PgDn в списке вариантов. */
const LIST_PAGE = 5;

/**
 * Если шапка (вопрос + контекст) не оставляет места списку — режем её до вопроса:
 * список важнее описания, полный вопрос всё равно остаётся в логе чата.
 */
function clampHeader(lines: string[], rows: number, tailRows: number, keepRows: number, dim: (s: string) => string): void {
	const max = Math.max(keepRows, rows - tailRows - RESERVED_ROWS - MIN_LIST_ROWS);
	if (max < 1 || lines.length <= max) return;
	lines.length = max;
	lines[max - 1] = dim("  …");
}

/**
 * Окно вариантов, влезающее в `budget` строк (подсказки «↑/↓ ещё N» — внутри
 * бюджета). Без этого попап длиннее терминала обрезался снизу: часть вариантов
 * нельзя было ни увидеть, ни выбрать.
 */
function pushWindow(lines: string[], items: string[][], focus: number, budget: number, dim: (s: string) => string): void {
	const sizes = items.map((item) => item.length);
	const total = sizes.reduce((a, b) => a + b, 0);
	const win = windowBySizes(sizes, Math.max(1, total > budget ? budget - 2 : budget), focus);
	if (win.start > 0) lines.push(dim(`  ↑ ещё ${win.start}`));
	let left = budget;
	for (let i = win.start; i <= win.end && left > 0; i++) {
		lines.push(...items[i].slice(0, left));
		left -= Math.min(items[i].length, left);
	}
	const below = items.length - win.end - 1;
	if (below > 0) lines.push(dim(`  ↓ ещё ${below}`));
}

function formatAnswerForModel(answer: AskAnswer): string {
	switch (answer.type) {
		case "text":
			return answer.label;
		case "other":
			return `Другое: ${answer.label}`;
		case "option":
			return `${answer.index}. ${answer.label}`;
	}
}

function answerSortRank(answer: AskAnswer): number {
	switch (answer.type) {
		case "option":
			return answer.index;
		case "other":
			return Number.MAX_SAFE_INTEGER - 1;
		case "text":
			return Number.MAX_SAFE_INTEGER;
	}
}

function sortAnswers(answers: AskAnswer[]): AskAnswer[] {
	return [...answers].sort((a, b) => answerSortRank(a) - answerSortRank(b));
}

function buildStructuredResult(
	status: AskUserQuestionStatus,
	question: string,
	mode: AskUserQuestionMode,
	answers: AskAnswer[],
	context?: string,
	message?: string,
) {
	return {
		status,
		question,
		context,
		mode,
		answers,
		message,
	} as AskUserQuestionResultDetails;
}

/**
 * Гонка UI-ожидания с отменой хода (Esc/abort). Без неё `await` висел бы до
 * конца сессии: вопрос открыт, агент уже отменён, tool_result никто не ждёт.
 * `undefined` = отменено.
 */
export function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.resolve(undefined);
	return new Promise<T | undefined>((resolve, reject) => {
		const onAbort = () => resolve(undefined);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

function cancelledResult(question: string, mode: AskUserQuestionMode, context?: string) {
	const message = "Пользователь отменил вопрос";
	return {
		content: [{ type: "text" as const, text: message }],
		details: buildStructuredResult("cancelled", question, mode, [], context, message),
	};
}

function unavailableResult(question: string, mode: AskUserQuestionMode, message: string, context?: string) {
	return {
		content: [{ type: "text" as const, text: message }],
		details: buildStructuredResult("unavailable", question, mode, [], context, message),
	};
}

function buildResult(question: string, context: string | undefined, mode: AskUserQuestionMode, answers: AskAnswer[]) {
	let text: string;
	if (mode === "text") {
		const answer = answers[0];
		text = answer.label.trim().length > 0 ? `Пользователь ответил: ${answer.label}` : "Пользователь отправил пустой ответ";
	} else if (mode === "single-select") {
		text = `Пользователь выбрал: ${formatAnswerForModel(answers[0])}`;
	} else {
		text = `Пользователь выбрал:\n${answers.map((answer) => `- ${formatAnswerForModel(answer)}`).join("\n")}`;
	}

	return {
		content: [{ type: "text" as const, text }],
		details: buildStructuredResult("answered", question, mode, answers, context),
	};
}

/**
 * Маркер «интерактив недоступен»: в RPC-режиме `ctx.hasUI === true`, но
 * `ctx.ui.custom` фабрикy не вызывает и возвращает undefined / Promise<undefined>
 * (docs pi: «custom() returns undefined»). Возвращаем его вместо `null`/`undefined`, чтобы
 * execute отдал unavailableResult, а не cancelledResult.
 */
const UI_UNAVAILABLE = Symbol("ask-user-question-unavailable");

type PopupOutcome<T> = T | null | undefined | typeof UI_UNAVAILABLE;

/**
 * Обёртка над `ctx.ui.custom`: 
 * - сохраняет `done` из factory-колбэка и по abort сигнала закрывает попап (done с
 *   защитой от двойного вызова) — сам `showExtensionCustom` signal не принимает, без
 *   этого abort оставлял осиротевший попап и висящий UI-лок;
 * - ловит RPC-случай, когда custom вернул не-промис или резолвнул undefined,
 *   ни разу не вызвав фабрику, — это недоступность, а не отмена.
 */
function runGuardedPopup<T>(
	ctx: any,
	signal: AbortSignal | undefined,
	factory: (tui: any, theme: any, kb: any, done: (result: T | null) => void) => any,
): Promise<PopupOutcome<T>> {
	let factoryRan = false;
	let popupDone: ((result: T | null | undefined) => void) | undefined;
	let closed = false;
	let onAbort: (() => void) | undefined;
	const guard = (result: T | null | undefined) => {
		if (closed) return;
		closed = true;
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		popupDone?.(result);
	};

	const customPromise = ctx.ui.custom((tui: any, theme: any, kb: any, done: (result: T | null) => void) => {
		factoryRan = true;
		popupDone = done;
		// компонент получает guard вместо pi-овского close: обычный выбор и abort идут через
		// один вход с защитой от двойного вызова
		return factory(tui, theme, kb, guard);
	});

	// RPC: custom вернул не-промис (undefined) — фабрика не запускалась, интерактив недоступен.
	if (!customPromise || typeof (customPromise as PromiseLike<T>).then !== "function") {
		return Promise.resolve(UI_UNAVAILABLE);
	}

	if (signal) {
		onAbort = () => guard(undefined);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}

	return (customPromise as Promise<T | null | undefined>).then((value) => {
		// RPC: обёртка withUIPrompt вернула Promise<undefined>, фабрику так и не дёрнули.
		if (value === undefined && !factoryRan) return UI_UNAVAILABLE;
		return value;
	});
}

async function askSingleChoice(
	ctx: any,
	question: string,
	context: string | undefined,
	options: AskOption[],
	signal: AbortSignal | undefined,
): Promise<PopupOutcome<AskAnswer>> {
	const otherLabel = getOtherLabel(options);
	const allOptions: DisplayOption[] = [
		...options.map((option, index) => ({ ...option, id: `option:${index}`, index: index + 1 })),
		{ id: "other", label: otherLabel, value: "__other__", isOther: true },
	];

	return runGuardedPopup<AskAnswer>(ctx, signal, (tui: any, theme: any, _kb: any, done: (result: AskAnswer | null) => void) => {
		let optionIndex = 0;
		let editMode = false;
		let cachedLines: string[] | undefined;
		let cachedWidth = -1;
		let cachedRows = -1;
		const editor = new Editor(tui, createEditorTheme(theme));

		editor.onSubmit = (value) => {
			const trimmed = value.trim();
			if (!trimmed) return;
			done({ type: "other", label: trimmed, value: trimmed });
		};

		function refresh() {
			cachedLines = undefined;
			tui.requestRender();
		}

		function step(delta: number) {
			optionIndex = Math.min(Math.max(optionIndex + delta, 0), allOptions.length - 1);
			refresh();
		}

		function handleInput(data: string) {
			if (editMode) {
				if (matchesKey(data, Key.escape)) {
					editMode = false;
					editor.setText("");
					refresh();
					return;
				}
				editor.handleInput(data);
				refresh();
				return;
			}

			if (matchesKey(data, Key.up)) return step(-1);
			if (matchesKey(data, Key.down)) return step(1);
			if (matchesKey(data, Key.pageUp)) return step(-LIST_PAGE);
			if (matchesKey(data, Key.pageDown)) return step(LIST_PAGE);
			if (matchesKey(data, Key.home)) {
				optionIndex = 0;
				return refresh();
			}
			if (matchesKey(data, Key.end)) {
				optionIndex = allOptions.length - 1;
				return refresh();
			}
			if (matchesKey(data, Key.enter)) {
				const selected = allOptions[optionIndex];
				if (selected.isOther) {
					editMode = true;
					editor.setText("");
					refresh();
					return;
				}
				done({
					type: "option",
					label: selected.label,
					value: selected.value,
					index: selected.index!,
				});
				return;
			}
			if (matchesKey(data, Key.escape)) {
				done(null);
			}
		}

		function render(width: number): string[] {
			// Кэш ОБЯЗАН быть ключен по размеру: pi-tui вызывает requestRender(), но НЕ
			// invalidate() при смене размера терминала, поэтому render() может быть
			// вызван повторно с новой шириной. Устаревшие строки большей ширины
			// срабатывают защиту TUI по ширине и роняют процесс.
			const rows = termRows(tui);
			if (cachedLines && cachedWidth === width && cachedRows === rows) return cachedLines;

			const lines: string[] = [];
			const add = (text: string) => lines.push(truncateToWidth(text, width));

			add(theme.fg("accent", "─".repeat(width)));
			addWrapped(lines, theme.fg("text", ` ${question}`), width);
			// ниже строки вопроса не режем — сам вопрос терять нельзя
			const keepRows = lines.length + 1;
			if (context) {
				lines.push("");
				addWrapped(lines, theme.fg("muted", ` ${context}`), width);
			}
			lines.push("");

			const items = allOptions.map((option, i) => {
				const item: string[] = [];
				const selected = i === optionIndex;
				const prefix = selected ? theme.fg("accent", "> ") : "  ";
				const label = option.isOther ? option.label : `${option.index}. ${option.label}`;
				const styled = selected ? theme.fg("accent", label) : theme.fg("text", label);
				item.push(truncateToWidth(`${prefix}${styled}`, width));
				if (option.description) addWrapped(item, theme.fg("muted", option.description), width, "     ");
				return item;
			});

			const tail: string[] = [""];
			if (editMode) {
				tail.push(truncateToWidth(theme.fg("muted", " Введите свой ответ:"), width));
				for (const line of editor.render(Math.max(1, width - 2))) {
					tail.push(truncateToWidth(` ${line}`, width));
				}
				tail.push("");
				tail.push(truncateToWidth(theme.fg("dim", " Enter отправить • Esc вернуться"), width));
			} else {
				tail.push(truncateToWidth(theme.fg("dim", " ↑↓ PgUp PgDn Home End • Enter выбрать • Esc отмена"), width));
			}
			tail.push(truncateToWidth(theme.fg("accent", "─".repeat(width)), width));

			clampHeader(lines, rows, tail.length, keepRows, (s) => theme.fg("dim", s));
			pushWindow(lines, items, optionIndex, Math.max(1, rows - lines.length - tail.length - RESERVED_ROWS), (s) =>
				theme.fg("dim", s),
			);
			lines.push(...tail);
			cachedLines = lines;
			cachedWidth = width;
			cachedRows = rows;
			return lines;
		}

		return {
			render,
			invalidate: () => {
				cachedLines = undefined;
				cachedRows = -1;
			},
			handleInput,
		};
	});
}

async function askMultiChoice(
	ctx: any,
	question: string,
	context: string | undefined,
	options: AskOption[],
	signal: AbortSignal | undefined,
): Promise<PopupOutcome<AskAnswer[]>> {
	const otherLabel = getOtherLabel(options);
	const choiceItems: DisplayOption[] = options.map((option, index) => ({
		...option,
		id: `option:${index}`,
		index: index + 1,
	}));
	const submitItem: DisplayOption = { id: "submit", label: "Отправить", value: "__submit__", isSubmit: true };
	// «Отправить» вне окна прокрутки и всегда рисуется снизу: иначе в коротком
	// терминале пункт, которым завершают мультивыбор, оказывался за обрезкой.
	const listItems: DisplayOption[] = [
		...choiceItems,
		{ id: "other", label: otherLabel, value: "__other__", isOther: true },
	];
	const allItems: DisplayOption[] = [...listItems, submitItem];

	return runGuardedPopup<AskAnswer[]>(ctx, signal, (tui: any, theme: any, _kb: any, done: (result: AskAnswer[] | null) => void) => {
		let optionIndex = 0;
		let editMode = false;
		let cachedLines: string[] | undefined;
		let cachedWidth = -1;
		let cachedRows = -1;
		const selected = new Map<string, AskAnswer>();
		const editor = new Editor(tui, createEditorTheme(theme));

		editor.onSubmit = (value) => {
			const trimmed = value.trim();
			if (!trimmed) return;
			selected.set("other", { type: "other", label: trimmed, value: trimmed });
			editMode = false;
			refresh();
		};

		function refresh() {
			cachedLines = undefined;
			tui.requestRender();
		}

		function toggleOption(item: DisplayOption) {
			if (selected.has(item.id)) {
				selected.delete(item.id);
			} else {
				selected.set(item.id, {
					type: "option",
					label: item.label,
					value: item.value,
					index: item.index!,
				});
			}
			refresh();
		}

		function step(delta: number) {
			optionIndex = Math.min(Math.max(optionIndex + delta, 0), allItems.length - 1);
			refresh();
		}

		function handleInput(data: string) {
			if (editMode) {
				if (matchesKey(data, Key.escape)) {
					editMode = false;
					editor.setText(selected.get("other")?.label || "");
					refresh();
					return;
				}
				editor.handleInput(data);
				refresh();
				return;
			}

			if (matchesKey(data, Key.up)) return step(-1);
			if (matchesKey(data, Key.down)) return step(1);
			if (matchesKey(data, Key.pageUp)) return step(-LIST_PAGE);
			if (matchesKey(data, Key.pageDown)) return step(LIST_PAGE);
			if (matchesKey(data, Key.home)) {
				optionIndex = 0;
				return refresh();
			}
			if (matchesKey(data, Key.end)) {
				optionIndex = allItems.length - 1;
				return refresh();
			}

			const current = allItems[optionIndex];
			if (matchesKey(data, Key.space)) {
				if (current.isSubmit) return;
				if (current.isOther) {
					if (selected.has("other")) {
						selected.delete("other");
						refresh();
					} else {
						editMode = true;
						editor.setText("");
						refresh();
					}
					return;
				}
				toggleOption(current);
				return;
			}

			if (matchesKey(data, Key.enter)) {
				if (current.isSubmit) {
					if (selected.size > 0) {
						done(sortAnswers(Array.from(selected.values())));
					}
					return;
				}
				if (current.isOther) {
					editMode = true;
					editor.setText(selected.get("other")?.label || "");
					refresh();
					return;
				}
				toggleOption(current);
				return;
			}

			if (matchesKey(data, Key.escape)) {
				done(null);
			}
		}

		function render(width: number): string[] {
			// Кэш ОБЯЗАН быть ключен по ширине: pi-tui вызывает requestRender(), но НЕ
			// invalidate() при смене размера терминала, поэтому render() может быть
			// вызван повторно с новой шириной. Устаревшие строки большей ширины
			// срабатывают защиту TUI по ширине и роняют процесс.
			const avail = termRows(tui);
			if (cachedLines && cachedWidth === width && cachedRows === avail) return cachedLines;

			const lines: string[] = [];
			const add = (text: string) => lines.push(truncateToWidth(text, width));

			add(theme.fg("accent", "─".repeat(width)));
			addWrapped(lines, theme.fg("text", ` ${question}`), width);
			// ниже строки вопроса не режем — сам вопрос терять нельзя
			const keepRows = lines.length + 1;
			if (context) {
				lines.push("");
				addWrapped(lines, theme.fg("muted", ` ${context}`), width);
			}
			lines.push("");

			const items = listItems.map((item, i) => {
				const rows: string[] = [];
				const isFocused = i === optionIndex;
				const prefix = isFocused ? theme.fg("accent", "> ") : "  ";

				if (item.isOther) {
					const other = selected.get("other");
					const marker = other ? "[x]" : "[ ]";
					const suffix = other ? ` — ${other.label}` : "";
					const styled = isFocused
						? theme.fg("accent", `${marker} ${item.label}${suffix}`)
						: theme.fg(other ? "success" : "text", `${marker} ${item.label}${suffix}`);
					rows.push(truncateToWidth(`${prefix}${styled}`, width));
					return rows;
				}

				const checked = selected.has(item.id);
				const marker = checked ? "[x]" : "[ ]";
				const label = `${marker} ${item.index}. ${item.label}`;
				const styled = isFocused
					? theme.fg("accent", label)
					: theme.fg(checked ? "success" : "text", label);
				rows.push(truncateToWidth(`${prefix}${styled}`, width));
				if (item.description) addWrapped(rows, theme.fg("muted", item.description), width, "     ");
				return rows;
			});

			const submitFocused = optionIndex >= listItems.length;
			const submitLabel = selected.size > 0 ? `✓ ${submitItem.label} (выбрано: ${selected.size})` : `○ ${submitItem.label}`;
			const tail: string[] = [
				"",
				truncateToWidth(
					submitFocused
						? `${theme.fg("accent", "> ")}${theme.fg("accent", submitLabel)}`
						: `  ${theme.fg(selected.size > 0 ? "success" : "dim", submitLabel)}`,
					width,
				),
			];
			if (editMode) {
				tail.push(truncateToWidth(theme.fg("muted", " Введите свой ответ:"), width));
				for (const line of editor.render(Math.max(1, width - 2))) {
					tail.push(truncateToWidth(` ${line}`, width));
				}
				tail.push("");
				tail.push(truncateToWidth(theme.fg("dim", " Enter сохранить • Esc вернуться"), width));
			} else {
				if (selected.size === 0) {
					tail.push(truncateToWidth(theme.fg("warning", " Выберите хотя бы один вариант перед отправкой."), width));
				}
				tail.push(truncateToWidth(theme.fg("dim", " ↑↓ PgUp PgDn Home End • Space вкл/выкл • Enter отправить • Esc отмена"), width));
			}

			clampHeader(lines, avail, tail.length, keepRows, (s) => theme.fg("dim", s));
			pushWindow(lines, items, Math.min(optionIndex, items.length - 1), Math.max(1, avail - lines.length - tail.length - RESERVED_ROWS), (s) =>
				theme.fg("dim", s),
			);
			lines.push(...tail, truncateToWidth(theme.fg("accent", "─".repeat(width)), width));
			cachedLines = lines;
			cachedWidth = width;
			cachedRows = avail;
			return lines;
		}

		return {
			render,
			invalidate: () => {
				cachedLines = undefined;
				cachedRows = -1;
			},
			handleInput,
		};
	});
}

// Общий UI-мьютекс. ctx.ui.custom()/editor обрабатывают только один активный
// вызов за раз, поэтому ВСЕ инструменты с всплывающими окнами
// (ask_user_question, quiz, ...) должны сериализоваться между собой, а не
// только между собой самими. Один мьютекс кладём в globalThis, чтобы разные
// файлы расширений могли им делиться без взаимных импортов.
const SHARED_UI_LOCK_KEY = "__piSharedUiLock";
function getSharedUiLock() {
	const g = globalThis as any;
	if (!g[SHARED_UI_LOCK_KEY]) {
		let chain: Promise<void> = Promise.resolve();
		g[SHARED_UI_LOCK_KEY] = {
			withLock<T>(fn: () => T | Promise<T>): Promise<T> {
				const prev = chain;
				let release: () => void;
				chain = new Promise<void>((r) => { release = r; });
				return prev.then(fn).finally(() => release!());
			},
		};
	}
	return g[SHARED_UI_LOCK_KEY] as { withLock<T>(fn: () => T | Promise<T>): Promise<T> };
}
const sharedUiLock = getSharedUiLock();

function withUILock<T>(fn: () => Promise<T>): Promise<T> {
	return sharedUiLock.withLock(fn);
}

export default function askUserQuestion(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_user_question",
		label: "ask_user_question",
		description:
			"Задай пользователю один вопрос и приостанови выполнение до ответа. Используй, когда требования неясны, нужны предпочтения пользователя, решение существенно повлияет на реализацию, или требуется подтверждение перед продолжением. Задавай ровно один вопрос на вызов инструмента; лучше сделать несколько отдельных вызовов, чем склеивать неродственные вопросы в один.",
		promptSnippet:
			"Используй этот инструмент, чтобы задать ровно один уточняющий вопрос, вопрос о пропущенном требовании, о предпочтениях или о решении перед продолжением.",
		promptGuidelines: [
			"Задавай ровно один вопрос на вызов инструмента.",
			"Если нужно ответить на несколько вопросов — сделай несколько отдельных вызовов ask_user_question, а не объединяй их в один промпт.",
			"Когда варианты заданы, пользователь всегда может выбрать «Другое» и ввести свой текстовый ответ.",
			"Используй multiSelect: true только когда нужны несколько ответов на один и тот же вопрос.",
			"Если рекомендуешь конкретный вариант, поставь его первым в списке и добавь «(рекомендуется)» в конец подписи.",
			"Когда требования, предпочтения или выбор реализации неясны, предпочитай этот инструмент догадкам.",
			"Используй этот инструмент, когда существует несколько валидных путей реализации и предпочтительный путь зависит от выбора пользователя.",
		],
		parameters: AskUserQuestionParams,
		prepareArguments(args) {
			const a = { ...(args ?? {}) } as Record<string, unknown>;
			if (typeof a.options === "string" || (Array.isArray(a.options) && a.options.some((o) => typeof o === "string"))) {
				a.options = repairOptions(a.options);
			}
			return a as Static<typeof AskUserQuestionParams>;
		},

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const options = normalizeOptions(params.options);
			const context = params.details?.trim() || undefined;
			const mode: AskUserQuestionMode = options.length === 0 ? "text" : params.multiSelect ? "multi-select" : "single-select";

			if (signal?.aborted) {
				return cancelledResult(params.question, mode, context);
			}

			if (!ctx.hasUI) {
				return unavailableResult(params.question, mode, "ask_user_question требует интерактивный режим (UI)", context);
			}

			return withUILock(async () => {
				if (mode === "text") {
					// editor НЕ проходит через ctx.ui.custom: у ctx.ui.editor нет done-хэндла и
					// публичного способа закрыть его из расширения (docs pi: editor(title, prefill)),
					// поэтому при abort спасает только withAbort — он резолвит undefined и отпускает
					// UI-лок; само текстовое окно доращивает pi ( Esc или submit ).
					const editorTitle = context ? `${params.question}\n\n${context}` : params.question;
					const answer = await withAbort(ctx.ui.editor(editorTitle), signal);
					if (answer === undefined) {
						return cancelledResult(params.question, mode, context);
					}
					return buildResult(params.question, context, mode, [
						{ type: "text", label: answer.trim(), value: answer.trim() },
					]);
				}

				if (mode === "single-select") {
					const answer = await withAbort(askSingleChoice(ctx, params.question, context, options, signal), signal);
					if (answer === UI_UNAVAILABLE) {
						return unavailableResult(params.question, mode, "ask_user_question требует интерактивный режим (UI)", context);
					}
					if (!answer) {
						return cancelledResult(params.question, mode, context);
					}
					return buildResult(params.question, context, mode, [answer]);
				}

				const answers = await withAbort(askMultiChoice(ctx, params.question, context, options, signal), signal);
				if (answers === UI_UNAVAILABLE) {
					return unavailableResult(params.question, mode, "ask_user_question требует интерактивный режим (UI)", context);
				}
				if (!answers) {
					return cancelledResult(params.question, mode, context);
				}
				return buildResult(params.question, context, mode, answers);
			});
		},

		renderCall(args, theme) {
			const options = normalizeOptions(args.options as Array<{ label: string; value?: string; description?: string }> | undefined);
			let text = theme.fg("toolTitle", theme.bold("ask_user_question ")) + theme.fg("muted", args.question);
			if (args.multiSelect) {
				text += theme.fg("dim", " [мультивыбор]");
			}
			if (options.length > 0) {
				const labels = [...options.map((option) => option.label), getOtherLabel(options)].join(", ");
				text += `\n${theme.fg("dim", `  Варианты: ${labels}`)}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme) {
			const details = result.details as AskUserQuestionResultDetails | undefined;
			if (!details) {
				const first = result.content[0];
				return new Text(first?.type === "text" ? first.text : "", 0, 0);
			}

			if (details.status === "cancelled") {
				return new Text(theme.fg("warning", details.message || "Отменено"), 0, 0);
			}

			if (details.status === "unavailable") {
				return new Text(theme.fg("warning", details.message || "ask_user_question недоступен"), 0, 0);
			}

			const lines = details.answers.map((answer) => {
				switch (answer.type) {
					case "text":
						return `${theme.fg("success", "✓ ")}${theme.fg("accent", answer.label || "(пустой ответ)")}`;
					case "other":
						return `${theme.fg("success", "✓ ")}${theme.fg("muted", "Другое: ")}${theme.fg("accent", answer.label)}`;
					case "option":
						return `${theme.fg("success", "✓ ")}${theme.fg("accent", `${answer.index}. ${answer.label}`)}`;
				}
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}
