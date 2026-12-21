import {
	AUTOFIX_RE,
	EN_RES, NAMING, NAMING_RES, RU_RES, STRUCTURE_RE, SYMBOLS_RE, WORDS_EN, WORDS_RU,
	type Category, type Config, type Scope,
} from "./config.ts";
import { codeToCommentsOnly } from "./bashfrag.ts";

/*
 * Номер строки по индексу символа. Индексы переводов считаются один раз на
 * текст (текст скана — тот же объект для всех правил), дальше бинарный поиск:
 * раньше было O(index) на каждое совпадение, и на большом tool_result с
 * сотнями совпадений это были секунды.
 */
let lineIndexCache: { text: string; nl: number[] } | null = null;

export function lineOf(text: string, index: number): number {
	if (lineIndexCache?.text !== text) {
		const nl: number[] = [];
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) nl.push(i);
		lineIndexCache = { text, nl };
	}
	const nl = lineIndexCache.nl;
	let lo = 0;
	let hi = nl.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (nl[mid] < index) lo = mid + 1;
		else hi = mid;
	}
	return lo + 1;
}

// ---------------------------------------------------------------------------
// Скан
// ---------------------------------------------------------------------------

export type Hit = { category: string; token: string; line: number };

function scanWords(text: string, res: RegExp[], words: string[], category: string, hits: Hit[], ignore: Set<string>): void {
	for (let i = 0; i < res.length; i++) {
		for (const m of text.matchAll(res[i])) {
			const token = words[i].toLowerCase();
			if (ignore.has(token)) continue;
			hits.push({ category, token, line: lineOf(text, m.index ?? 0) });
		}
	}
}

export function scanScope(text: string, scope: Scope, cfg: Config): Hit[] {
	const hits: Hit[] = [];
	const on = (c: Category) => cfg.categories.has(c);
	const hasIgnore = (tok: string) => cfg.ignore.has(tok.toLowerCase());

	// В коде сканируем только комментарии (эвристика по началу строки):
	// длина и число строк сохраняются — номера строк в причинах остаются верными.
	if (scope === "code") text = codeToCommentsOnly(text);

	if (on("symbols")) {
		for (const m of text.matchAll(SYMBOLS_RE)) {
			if (hasIgnore(m[0])) continue;
			hits.push({ category: "symbols", token: m[0], line: lineOf(text, m.index ?? 0) });
		}
	}
	if (on("words-ru")) scanWords(text, RU_RES, WORDS_RU, "words-ru", hits, cfg.ignore);
	if (on("words-en")) scanWords(text, EN_RES, WORDS_EN, "words-en", hits, cfg.ignore);
	for (const w of cfg.words) {
		for (const m of text.matchAll(w.re)) hits.push({ category: "words", token: w.word.toLowerCase(), line: lineOf(text, m.index ?? 0) });
	}

	if (scope === "markdown" && on("naming")) {
		// «Умные названия» — только в заголовках документов.
		for (const h of text.matchAll(/^#{1,6}\s.*$/gm)) {
			const head = h[0];
			for (let i = 0; i < NAMING_RES.length; i++) {
				for (const m of head.matchAll(NAMING_RES[i])) {
					if (hasIgnore(NAMING[i])) continue;
					hits.push({ category: "naming", token: NAMING[i].toLowerCase(), line: lineOf(text, (h.index ?? 0) + (m.index ?? 0)) });
				}
			}
		}
	}
	if (scope === "commit" && on("naming")) {
		scanWords(text, NAMING_RES, NAMING, "naming", hits, cfg.ignore);
	}

	if (scope === "markdown" && on("structure")) {
		for (const m of text.matchAll(STRUCTURE_RE)) {
			hits.push({ category: "structure", token: "**…:** в буллете", line: lineOf(text, m.index ?? 0) });
		}
	}
	return hits;
}

/** Убирает символы-маркеры (механически исправимое). */
export function stripSymbols(text: string): string {
	return text.replace(AUTOFIX_RE, "");
}

// ---------------------------------------------------------------------------
// Фабрика
// ---------------------------------------------------------------------------

export const CATEGORY_LABEL: Record<string, string> = {
	symbols: "эмодзи/стрелки",
	"words-ru": "слова-маркеры (RU)",
	"words-en": "слова-маркеры (EN)",
	words: "слова (из конфига)",
	naming: "умные названия",
	structure: "структура",
};

/** Причина блокировки: сгруппированные находки с номерами строк. */
export function describeHits(hits: Hit[], limit = 5): string {
	const byCat = new Map<string, Hit[]>();
	for (const h of hits) {
		const arr = byCat.get(h.category) ?? [];
		arr.push(h);
		byCat.set(h.category, arr);
	}
	const parts: string[] = [];
	for (const [cat, hs] of byCat) {
		const shown = hs.slice(0, limit).map((h) => `«${h.token}» (стр. ${h.line})`).join(", ");
		const rest = hs.length - Math.min(hs.length, limit);
		parts.push(`${CATEGORY_LABEL[cat] ?? cat}: ${shown}${rest > 0 ? ` …и ещё ${rest}` : ""}`);
	}
	return parts.join("; ");
}

export function blockReason(subject: string, hits: Hit[]): string {
	return (
		`text-guard: в ${subject} найдены маркеры ИИ-стиля: ${describeHits(hits)}. ` +
		"Перепиши этот текст простым человеческим языком: без эмодзи, стрелок и чек-маркеров, " +
		"без вводных слов («давайте», «итак», «стоит отметить», let's, in conclusion), без " +
		"рекламной лексики (delve, leverage, seamless, robust) и без умных названий. Кратко и по делу."
	);
}
