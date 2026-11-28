/**
 * Общая мелочь для попапов расширений: сколько строк терминала доступно и
 * какое окно элементов в них влезает при видимом «курсоре».
 *
 * pi-tui не ограничивает высоту inline-компонента (`ctx.ui.custom`), поэтому
 * попап длиннее терминала обрезается снизу вместе с подсказкой клавиш и
 * последними вариантами — их нельзя ни увидеть, ни выбрать.
 */

/** Строки терминала (с запасом на строку статуса). Без TUI — консервативно. */
export function termRows(tui: unknown): number {
	const rows = (tui as { terminal?: { rows?: number } } | null)?.terminal?.rows;
	return Math.max(8, rows ?? 24);
}

export interface LineWindow {
	start: number;
	end: number;
}

/**
 * Окно элементов `[start, end]` с суммарной высотой <= budget, всегда включающее
 * `focus`. Элемент выше бюджета показывается обрезанным (один focus-элемент).
 */
export function windowBySizes(sizes: number[], budget: number, focus: number): LineWindow {
	if (sizes.length === 0) return { start: 0, end: -1 };
	let start = Math.min(Math.max(focus, 0), sizes.length - 1);
	let end = start;
	let used = sizes[start];
	while (end + 1 < sizes.length && used + sizes[end + 1] <= budget) used += sizes[++end];
	while (start - 1 >= 0 && used + sizes[start - 1] <= budget) used += sizes[--start];
	return { start, end };
}
