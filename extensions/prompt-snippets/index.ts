/**
 * Prompt Snippets — набор одноцелевых промпт-правил, которые можно комбинировать.
 *
 * Каждый сниппет — markdown-файл с frontmatter (name, description,
 * placement, order) в каталоге `snippets/` рядом с этим файлом.
 *
 * - alt+s или /snippets открывает меню переключения (space: вкл/выкл,
 *   tab: предпросмотр, enter: применить, esc: отмена). Меню — рамка с
 *   прокруткой.
 * - Активные сниппеты показываются виджетом над редактором: группы
 *   prepend и append визуально различаются.
 * - При отправке сообщения тела активных сниппентов вставляются в текст
 *   по порядку (группа prepend, отсортированная по `order`, затем ваш
 *   текст, затем группа append, отсортированная по `order`).
 * - Переключатели сбрасываются в выключенное состояние после каждой
 *   отправки и при старте сессии.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

interface Snippet {
	/** Имя файла, например "concise.md" */
	id: string;
	name: string;
	description: string;
	placement: "prepend" | "append";
	order: number;
	/** Имя взаимоисключающей группы; пустая/whitespace — не группа. */
	group?: string;
	/** true — остаётся включённым после отправки (режим на сессию, а не на сообщение). */
	sticky?: boolean;
	body: string;
}

const extensionDir = dirname(fileURLToPath(import.meta.url));
const snippetsDir = join(extensionDir, "snippets");
const WIDGET_ID = "prompt-snippets";

/** Обычное сообщение (не slash-команда и не `!`-режим) — сниппеты применимы. */
export function transformable(text: string): boolean {
	const t = text.trim();
	return !t.startsWith("/") && !t.startsWith("!");
}

export function parseSnippet(filename: string, raw: string): Snippet | null {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) return null;

	const meta: Record<string, string> = {};
	for (const line of match[1].split(/\r?\n/)) {
		const kv = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
		if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
	}

	const body = match[2].trim();
	if (!body) return null;

	const parsedOrder = Number.parseInt(meta.order ?? "", 10);
	return {
		id: filename,
		name: meta.name || filename.replace(/\.md$/i, ""),
		description: meta.description ?? "",
		placement: meta.placement === "prepend" ? "prepend" : "append",
		order: Number.isFinite(parsedOrder) ? parsedOrder : 9999,
		group: (meta.group ?? "").trim() || undefined,
		sticky: (meta.sticky ?? "").trim().toLowerCase() === "true" || undefined,
		body,
	};
}

/**
 * Загружает все сниппеты: группа prepend первой, append последней, внутри — по (order, name).
 * skipped — имена .md-файлов, которые не разобраны (нет frontmatter / пустое тело / не читается).
 */
export function loadSnippets(dir: string = snippetsDir): { snippets: Snippet[]; skipped: string[] } {
	const skipped: string[] = [];
	if (!existsSync(dir)) return { snippets: [], skipped };
	const snippets: Snippet[] = [];
	for (const file of readdirSync(dir)) {
		if (!file.toLowerCase().endsWith(".md")) continue;
		try {
			const snippet = parseSnippet(file, readFileSync(join(dir, file), "utf8"));
			if (snippet) snippets.push(snippet);
			else skipped.push(file);
		} catch {
			skipped.push(file);
		}
	}
	const byOrder = (a: Snippet, b: Snippet) => a.order - b.order || a.name.localeCompare(b.name);
	return {
		snippets: [
			...snippets.filter((s) => s.placement === "prepend").sort(byOrder),
			...snippets.filter((s) => s.placement === "append").sort(byOrder),
		],
		skipped,
	};
}

/** После отправки активными остаются только sticky-сниппеты. */
export function remainingEnabled(active: Snippet[]): Set<string> {
	return new Set(active.filter((s) => s.sticky).map((s) => s.id));
}

/**
 * Переключение сниппета в рабочей копии: включение гасит соседей по той же
 * непустой группе (взаимоисключающие режимы), выключение ничего не включает.
 */
export function applyToggle(working: Set<string>, snippet: Snippet, all: Snippet[]): void {
	if (working.has(snippet.id)) {
		working.delete(snippet.id);
		return;
	}
	if (snippet.group) {
		for (const s of all) {
			if (s.id !== snippet.id && s.group === snippet.group) working.delete(s.id);
		}
	}
	working.add(snippet.id);
}

export default function (pi: ExtensionAPI) {
	// Сниппеты, последние увиденные на диске (отсортированные). Обновляются при каждом открытии меню и отправке сообщения.
	let snippets: Snippet[] = [];
	// Ids текущих включённых сниппетов. Сбрасываются после каждой отправки и при старте сессии.
	let enabled = new Set<string>();
	// Имена .md, не разобранных на последнем сканировании — видны в меню.
	let skippedFiles: string[] = [];

	function reloadSnippets(): void {
		const loaded = loadSnippets();
		snippets = loaded.snippets;
		skippedFiles = loaded.skipped;
	}

	function updateWidget(ctx: ExtensionContext) {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const active = snippets.filter((s) => enabled.has(s.id));
		const prepends = active.filter((s) => s.placement === "prepend");
		const appends = active.filter((s) => s.placement === "append");

		if (prepends.length === 0 && appends.length === 0) {
			ctx.ui.setWidget(WIDGET_ID, undefined);
			return;
		}

		const theme = ctx.ui.theme;
		const lines: string[] = [];
		if (prepends.length > 0) {
			lines.push(theme.fg("accent", `↑ в начало: ${prepends.map((s) => s.name).join(" · ")}`));
		}
		if (appends.length > 0) {
			lines.push(theme.fg("warning", `↓ в конец: ${appends.map((s) => s.name).join(" · ")}`));
		}
		ctx.ui.setWidget(WIDGET_ID, lines);
	}

	async function openMenu(ctx: ExtensionContext) {
		if (ctx.mode !== "tui") {
			ctx.ui.notify("Меню сниппетов требует интерактивный режим (TUI)", "warning");
			return;
		}

		reloadSnippets();
		// Выкидываем переключатели для сниппетов, которых больше нет на диске.
		enabled = new Set([...enabled].filter((id) => snippets.some((s) => s.id === id)));

		if (snippets.length === 0) {
			ctx.ui.notify(`Сниппеты не найдены в ${snippetsDir}`, "warning");
			updateWidget(ctx);
			return;
		}

		// Рабочая копия; применяется в `enabled` только после подтверждения.
		const working = new Set(enabled);

		const confirmed = await ctx.ui.custom<boolean>((tui, theme, _keybindings, done) => {
			const prepends = snippets.filter((s) => s.placement === "prepend");
			const appends = snippets.filter((s) => s.placement === "append");
			const items = [...prepends, ...appends];

			let mode: "list" | "preview" = "list";
			let cursor = 0;
			let listScroll = 0;
			let previewScroll = 0;

			const itemRow = (snippet: Snippet, idx: number, width: number): string => {
				const pointer = idx === cursor ? theme.fg("accent", "> ") : "  ";
				const checkbox = working.has(snippet.id) ? theme.fg("success", "[x]") : theme.fg("dim", "[ ]");
				const desc = snippet.description ? theme.fg("dim", ` — ${snippet.description}`) : "";
				return truncateToWidth(`${pointer}${checkbox} ${theme.bold(snippet.name)}${desc}`, width);
			};

			/** Строки списка с индексом элемента для каждой строки (null для заголовков/пустых). */
			const buildListRows = (width: number): { text: string; itemIndex: number | null }[] => {
				const rows: { text: string; itemIndex: number | null }[] = [];
				rows.push({ text: theme.fg("dim", "↑ PREPEND — добавляется перед вашим сообщением"), itemIndex: null });
				prepends.forEach((s, i) => rows.push({ text: itemRow(s, i, width), itemIndex: i }));
				rows.push({ text: "", itemIndex: null });
				rows.push({ text: theme.fg("dim", "↓ APPEND — добавляется после вашего сообщения"), itemIndex: null });
				appends.forEach((s, i) => rows.push({ text: itemRow(s, prepends.length + i, width), itemIndex: prepends.length + i }));
				return rows;
			};

			const buildPreviewRows = (snippet: Snippet, width: number): string[] => {
				const rows: string[] = [];
				rows.push(truncateToWidth(theme.bold(snippet.name), width));
				rows.push(truncateToWidth(theme.fg("dim", `${snippet.placement} · order ${snippet.order}${snippet.sticky ? " · sticky" : ""} · ${snippet.id}`), width));
				rows.push(theme.fg("dim", "─".repeat(Math.min(width, 40))));
				for (const line of snippet.body.split("\n")) {
					for (const wrapped of wrapTextWithAnsi(line, width)) {
						rows.push(truncateToWidth(wrapped, width));
					}
				}
				return rows;
			};

			/**
			 * Обрезает `lines` до прокручиваемого окна высотой не более `maxView` строк,
			 * оставляя место под индикаторы при обрыве. Возвращает видимые строки
			 * и зажатую позицию прокрутки. Если задан `focusRow`, прокручивает так,
			 * чтобы строка оставалась видимой.
			 */
			const viewport = (
				lines: string[],
				scroll: number,
				maxView: number,
				focusRow?: number,
			): { out: string[]; scroll: number } => {
				const clipped = lines.length > maxView;
				const view = clipped ? Math.max(1, maxView - 2) : maxView;

				let s = Math.min(Math.max(0, scroll), Math.max(0, lines.length - view));
				if (focusRow !== undefined) {
					if (focusRow < s) s = focusRow;
					else if (focusRow >= s + view) s = focusRow - view + 1;
				}

				const visible = lines.slice(s, s + view);
				if (!clipped) return { out: visible, scroll: s };

				const above = s;
				const below = lines.length - (s + view);
				return {
					out: [
						above > 0 ? theme.fg("dim", `  ↑ ещё ${above}`) : "",
						...visible,
						below > 0 ? theme.fg("dim", `  ↓ ещё ${below}`) : "",
					],
					scroll: s,
				};
			};

			return {
				render(width: number): string[] {
					// Резервируем строки для: верхней рамки, заголовка, пустых строк, подсказок, нижней рамки.
					const maxView = Math.max(5, tui.terminal.rows - 10);

					let content: string[];
					let title: string;
					let hints: string;
					if (mode === "list") {
						const rows = buildListRows(width);
						const cursorRow = rows.findIndex((r) => r.itemIndex === cursor);
						const v = viewport(rows.map((r) => r.text), listScroll, maxView, cursorRow);
						content = v.out;
						listScroll = v.scroll;
						title = "Сниппеты промптов";
						hints = "↑↓ навигация • Space вкл/выкл • Tab предпросмотр • Enter применить • Esc отмена";
					} else {
						const snippet = items[cursor];
						const rows = buildPreviewRows(snippet, width);
						const v = viewport(rows, previewScroll, maxView);
						content = v.out;
						previewScroll = v.scroll;
						title = `Предпросмотр: ${snippet.name}`;
						hints = "↑↓ прокрутка • Tab/Esc назад";
					}

					return [
						theme.fg("accent", "─".repeat(width)),
						truncateToWidth(` ${theme.fg("accent", theme.bold(title))}`, width),
						"",
						...content,
						"",
						truncateToWidth(theme.fg("dim", ` ${hints}`), width),
						...(mode === "list" && skippedFiles.length > 0
							? [truncateToWidth(theme.fg("error", `не разобраны: ${skippedFiles.join(", ")}`), width)]
							: []),
						theme.fg("accent", "─".repeat(width)),
					];
				},
				invalidate() {},
				handleInput(data: string) {
					if (mode === "list") {
						if (matchesKey(data, Key.up)) {
							cursor = (cursor - 1 + items.length) % items.length;
							tui.requestRender();
						} else if (matchesKey(data, Key.down)) {
							cursor = (cursor + 1) % items.length;
							tui.requestRender();
						} else if (matchesKey(data, Key.space)) {
							applyToggle(working, items[cursor], snippets);
							tui.requestRender();
						} else if (matchesKey(data, Key.tab)) {
							mode = "preview";
							previewScroll = 0;
							tui.requestRender();
						} else if (matchesKey(data, Key.enter)) {
							done(true);
						} else if (matchesKey(data, Key.escape)) {
							done(false);
						}
					} else {
						if (matchesKey(data, Key.up)) {
							previewScroll--;
							tui.requestRender();
						} else if (matchesKey(data, Key.down)) {
							previewScroll++;
							tui.requestRender();
						} else if (matchesKey(data, Key.tab) || matchesKey(data, Key.escape)) {
							mode = "list";
							tui.requestRender();
						}
					}
				},
			};
		});

		if (confirmed) {
			enabled = working;
		}
		updateWidget(ctx);
	}

	pi.on("session_start", (_event, ctx) => {
		enabled = new Set();
		reloadSnippets();
		if (!existsSync(snippetsDir)) mkdirSync(snippetsDir, { recursive: true });
		updateWidget(ctx);
	});

	pi.on("input", async (event, ctx) => {
		if (enabled.size === 0) return; // продолжаем без изменений
		// Slash-команды и шаблоны раскрываются ПОСЛЕ input (docs/extensions.md):
		// prepend-правило, вклеенное перед `/skill:...` или `/compact`, ломает
		// раскрытие, а для `!`-режима правила бессмысленны. Такое сообщение
		// прокидываем нетронутым и переключатели НЕ сбрасываем — сниппеты
		// дождутся следующего обычного сообщения.
		if (!transformable(event.text)) return;

		reloadSnippets();
		const active = snippets.filter((s) => enabled.has(s.id));
		enabled = remainingEnabled(active);
		updateWidget(ctx);

		if (active.length === 0) return; // все включённые сниппеты исчезли с диска

		const prependBodies = active.filter((s) => s.placement === "prepend").map((s) => s.body);
		const appendBodies = active.filter((s) => s.placement === "append").map((s) => s.body);
		return {
			action: "transform",
			text: [...prependBodies, event.text, ...appendBodies].join("\n\n"),
		};
	});

	pi.registerShortcut("alt+s", {
		description: "Меню сниппетов промптов",
		handler: async (ctx) => {
			await openMenu(ctx);
		},
	});

	pi.registerCommand("snippets", {
		description: "Открыть меню выбора сниппетов промптов",
		handler: async (_args, ctx) => {
			await openMenu(ctx);
		},
	});
}
