import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Mode = "off" | "warn" | "strict";
export const DEFAULT_MODE: Mode = "warn";


/**
 * Символы-маркеры: стрелки (2190–21FF), декоративные символы и чек-маркеры
 * (2600–27BF: ✓ ✔ ✅ ➜ ⚠), стрелки/звёзды (2B00–2BFF: ⭐ ⬆), эмодзи
 * (1F000–1FAFF), variation selector FE0F. Всё это — механически исправимое.
 */
const SYMBOLS_SRC = "\\u2190-\\u21FF\\u2600-\\u27BF\\u2B00-\\u2BFF\\u{1F000}-\\u{1FAFF}\\u{FE0F}";
export const SYMBOLS_RE = new RegExp(`[${SYMBOLS_SRC}]`, "gu");
/** Для автофикса: символ вместе со следующим пробелом («🎉 Release» → «Release»). */
export const AUTOFIX_RE = new RegExp(`[${SYMBOLS_SRC}][ \\t]?`, "gu");

/** Слова-маркеры, RU. */
export const WORDS_RU = [
	"давайте",
	"давай",
	"итак",
	"простыми словами",
	"на самом деле",
	"стоит отметить",
	"важно понимать",
	"подводя итог",
	"в целом",
	"кстати",
	"надеюсь",
	"с удовольствием",
	"конечно!",
];

/** Слова-маркеры, EN. */
export const WORDS_EN = [
	"delve",
	"moreover",
	"furthermore",
	"leverage",
	"seamless",
	"robust",
	"comprehensive",
	"cutting-edge",
	"elevate",
	"journey",
	"realm",
	"showcase",
	"let's",
	"sure!",
	"great!",
	"in conclusion",
	"tl;dr",
];

/**
 * «Умные названия»: сканируются только заголовки документов и коммиты —
 * в обычном тексте/комментариях эти слова часто легитимны (magic number и т.п.).
 */
export const NAMING = ["wizard", "magic", "awesome", "ultimate", "ninja", "rockstar", "магия", "волшебный"];

/** Структурный маркер: жирная «метка» в буллете (`**Note:** …`). */
export const STRUCTURE_RE = /^\s*[-*+]\s+\*\*[^*\n]{1,60}:\*\*/gm;

/** Категории проверки (id для конфига и статистики). */
export const ALL_CATEGORIES = ["symbols", "words-ru", "words-en", "naming", "structure"] as const;
export type Category = (typeof ALL_CATEGORIES)[number];

export type Scope = "markdown" | "commit" | "code" | "plain" | "chat";

const DOC_EXTS = new Set([".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc"]);
const CODE_EXTS = new Set([
	".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".swift",
	".c", ".h", ".cpp", ".hpp", ".cc", ".cs", ".php", ".sh", ".bash", ".zsh", ".lua", ".sql",
	".html", ".vue", ".svelte", ".css", ".scss", ".less", ".toml", ".yaml", ".yml", ".ini", ".cfg",
	".conf", ".pl", ".ex", ".exs", ".erl", ".hrl", ".scala", ".clj", ".dart",
]);

/** Глобы путей, которые не сканируем никогда (данные, артефакты, бинарное). */
const DEFAULT_SKIP = [
	"**/*.json", "**/*.jsonc", "**/*.lock", "**/*.svg", "**/*.snap", "**/*.min.*",
	"**/pnpm-lock.yaml", "**/yarn.lock", "**/bun.lockb", "**/*.ico", "**/*.png", "**/*.jpg", "**/*.gif",
];

/** Правила стиля в системный промпт (профилактика важнее блокировок). */
export const STYLE_SECTION = [
	"Write plain, human text everywhere: docs, comments, commit messages, answers.",
	"- No emoji, arrows (→, ⇒), checkmarks (✓, ✔) or any decorative unicode.",
	'- No filler openers: «давайте», «итак», «стоит отметить», "let\'s", "sure!", "great!", "in conclusion".',
	"- No AI-flavored vocabulary: delve, leverage, seamless, robust, comprehensive, and similar.",
	"- No clever names (wizard, magic, awesome, ultimate, ninja) in titles and commits.",
	"- Short declarative sentences. Concrete over generic. No bold label in every bullet.",
].join("\n");

// ---------------------------------------------------------------------------
// Компиляция словарей
// ---------------------------------------------------------------------------

/**
 * Строка словаря → regex с границами слова (\p{L} — работает и для кириллицы).
 * Апострофы учитывают типографику (let's / let’s), пробелы — любую длину.
 */
function wordRegex(entry: string): RegExp {
	const body = entry
		.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		.replace(/'/g, "['’]")
		.replace(/\s+/g, "\\s+");
	return new RegExp(`(?<!\\p{L})${body}(?!\\p{L})`, "giu");
}

export const RU_RES = WORDS_RU.map(wordRegex);
export const EN_RES = WORDS_EN.map(wordRegex);
export const NAMING_RES = NAMING.map(wordRegex);

// ---------------------------------------------------------------------------
// Конфиг (.text-guard.json в CWD)
// ---------------------------------------------------------------------------

export type Config = {
	skip: RegExp[]; // пути, которые не сканируем (дефолт + пользовательские)
	words: Array<{ word: string; re: RegExp }>; // пользовательские слова-маркеры
	ignore: Set<string>; // слова/токены, исключённые из проверки
	categories: Set<string>; // включённые категории
};

/** Glob пути-суффикса: `*` не пересекает `/`, `**` — любая глубина, якорь «конец
 *  пути». НЕ то же самое, что injection-guard/config.ts (там полный путь, `*`
 * пересекает `/`): одинаковые паттерны в .text-guard.json и .injection-guard.json
 *  значат разное; унификация — только с baseline-тестами на реальных конфигах. */
function globToRegExp(glob: string): RegExp {
	const body = glob
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*/g, "::")
		.replace(/\*/g, "[^/]*")
		.replace(/::/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`(?:^|/)${body}$`, "i");
}

export function readConfig(cwd: string, ctx?: ExtensionContext): Config {
	const cfg: Config = {
		skip: DEFAULT_SKIP.map(globToRegExp),
		words: [],
		ignore: new Set(),
		categories: new Set<string>(ALL_CATEGORIES),
	};
	const file = path.join(cwd, ".text-guard.json");
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		if (fs.existsSync(file) && ctx?.hasUI) {
			ctx.ui.notify(`text-guard: невалидный JSON в ${file} — файл проигнорирован`, "warning");
		}
		return cfg;
	}
	const o = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
	const asStrings = (v: unknown): string[] =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
	for (const g of asStrings(o.skip)) cfg.skip.push(globToRegExp(g));
	for (const w of asStrings(o.words)) cfg.words.push({ word: w, re: wordRegex(w) });
	for (const w of asStrings(o.ignore)) cfg.ignore.add(w.toLowerCase());
	const cats = asStrings(o.categories);
	if (cats.length) cfg.categories = new Set(cats.filter((c) => (ALL_CATEGORIES as readonly string[]).includes(c)));
	return cfg;
}

export function isSkipped(p: string, cfg: Config): boolean {
	const norm = p.replace(/\\/g, "/");
	if (/(^|\/)(node_modules|\.git|\.next|dist|build|coverage)(\/|$)/.test(norm)) return true;
	return cfg.skip.some((re) => re.test(norm));
}

export function scopeForPath(p: string): Scope {
	const ext = path.extname(p).toLowerCase();
	if (DOC_EXTS.has(ext)) return "markdown";
	if (CODE_EXTS.has(ext)) return "code";
	return "plain";
}
