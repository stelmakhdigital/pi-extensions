/**
 * Golden-бейзлайнов glob'ов двух guard'ов (см. AGENTS: унификация globToRegExp
 * только с baseline-тестами на реальных конфигах).
 *
 * 1) Матрица поведения: каждый паттерн × набор путей, ожидается match/no-match.
 *    Проверяется через ДИАЛЕКТЫ общего движка extensions/glob.ts и через
 *    публичный API guard'ов — все три обязаны совпадать побайтово.
 * 2) Побайтовая идентичность диалектов: скомпилированный RegExp движка обязан
 *    равняться regex, собранным по эталонным формулам (дословный текст
 *    исходников до унификации, зафиксирован здесь как строки).
 * 3) text-guard: DEFAULT_SKIP через readConfig матчит типовой путь проекта.
 */
import assert from "node:assert/strict";
import { createJiti } from "jiti";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const jiti = createJiti(fileURLToPath(import.meta.url));
const results = [];
async function check(name, fn) {
	try { await fn(); results.push(["ok  ", name]); console.log(`ok   ${name}`); }
	catch (e) { results.push(["FAIL", name]); console.log(`FAIL ${name}: ${e.message.split("\n")[0]}`); }
}

const glob = jiti("../extensions/glob.ts");
const { globToRegExp } = glob;

// ── эталоны: ДОСЛОВНЫЕ формулы исходников до унификации (не менять) ──
// text-guard/config.ts (путь-суффикс):
const TG_REF = (g) => new RegExp(`(?:^|/)${g
	.replace(/[.+^${}()|[\]\\]/g, "\\$&")
	.replace(/\*\*/g, "::")
	.replace(/\*/g, "[^/]*")
	.replace(/::/g, ".*")
	.replace(/\?/g, ".")}$`, "i");
// injection-guard/config.ts (полный путь):
const IG_REF = (g) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");

// ── 1. побайтовая идентичность движка эталонам на пучке паттернов ──
const PATTERNS = [
	"*.env", "**/node_modules/**", "src/*.ts", "a::b", "*.log.*", "x?y.ts",
	".git/config", "**/dist/*", "a.*.b", "[evil]", "no*such", "UPPER.TXT",
	"secret-paths/**/prod.yml", "**", "*", "deep/**/deeper/**/x", "tr\\ail",
	"paren(s).js", "brack[et].js", "c:\\win\\path", "dollar$.txt",
];
await check("движок ≡ эталон text-guard (побайтово source+flags)", () => {
	for (const p of PATTERNS) {
		const got = globToRegExp(p, "tg-path-suffix");
		const ref = TG_REF(p);
		assert.equal(got.source, ref.source, `source для ${JSON.stringify(p)}`);
		assert.equal(got.flags, ref.flags, `flags для ${JSON.stringify(p)}`);
	}
});
await check("движок ≡ эталон injection-guard (побайтово source+flags)", () => {
	for (const p of PATTERNS) {
		const got = globToRegExp(p, "ig-full");
		const ref = IG_REF(p);
		assert.equal(got.source, ref.source, `source для ${JSON.stringify(p)}`);
		assert.equal(got.flags, ref.flags, `flags для ${JSON.stringify(p)}`);
	}
});

// ── 2. матрица поведения: [паттерн, путь, ожидание] ──
const TG_CASES = [
	["*.env", "/proj/.env", true],
	["*.env", "/proj/sub/.env", true],        // суффикс-якорь: любой хвост пути
	["*.env", "/proj/env", false],
	["src/*.ts", "/proj/src/a.ts", true],
	["src/*.ts", "/proj/src/sub/a.ts", false], // * не пересекает /
	["src/**/*.ts", "/proj/src/sub/deep/a.ts", true],
	["**/node_modules/**", "/x/node_modules/pkg/index.js", true],
	["*.log.*", "/a/b/app.log.1", true],
	["x?y.ts", "/p/xay.ts", true],
	["x?y.ts", "/p/x/y.ts", true],            // ? НЕ экранирует /: один символ = слеш
	["a::b", "/p/aANYb", true],               // КВАЗИ-РЕГРЕССИЯ: :: = тот же placeholder, что **
	["a::b", "/p/a::b", true],                // буквальные :: тоже разворачиваются в .*
	["UPPER.TXT", "/p/x/upper.txt", true],    // регистронезависимость
	["[evil]", "/p/[evil]", true],            // [] экранированы, литерал
	["*", "/p/anyfile", true],                // суффикс-якорь: последний сегмент
	["", "/p/", true],                        // пустой паттерн матчит пустой хвост
	["deep/**/x", "/a/b/x", false],
	["p*..b", "/p/pQ..b", true],              // `.` экранирован, а `*` матчит Q.
	["dollar$.txt", "/p/dollar$.txt", true],  // $ вне якоря не магия? — golden как есть
];
await check("text-guard диалект: матрица поведения", () => {
	for (const [pat, path, want] of TG_CASES) {
		assert.equal(globToRegExp(pat, "tg-path-suffix").test(path), want, `${JSON.stringify(pat)} vs ${path} (ждём ${want})`);
	}
});

const IG_CASES = [
	["*.env", "/proj/.env", true],            // .* жрёт префикс до якоря
	["*", "/proj/.env", true],                // .* проходит через /
	["*.env", "a/b/.env", true],
	["/secrets/*", "/secrets/key.pem", true],
	["/secrets/*", "/secrets/a/key.pem", true], // * ЖРЕТ слеши — эталон old-семантики
	["/secrets/*", "/other/key.pem", false],
	["a::b", "/p/a::b", false],                // ig: :: литерал + строгий якорь (в tg разворачивается в .*)
	["x?y", "xay", true],
	["x?y", "x\ny", false],                   // . без /s — перевод строки не матчится
	["UPPER.TXT", "upper.txt", true],
	["[evil]", "[evil]", true],
	["no*such", "noXsuch", true],
	["", "", true],
	["dollar$.txt", "dollarX.txt", false],    // $ экранирован в middle — golden
	["dollar$.txt", "dollar$.txt", true],
];
await check("injection-guard диалект: матрица поведения", () => {
	for (const [pat, path, want] of IG_CASES) {
		assert.equal(globToRegExp(pat, "ig-full").test(path), want, `${JSON.stringify(pat)} vs ${path} (ждём ${want})`);
	}
});

// ── 3. публичный API guard'ов обязан совпадать с движком ──
const igCfg = jiti("../extensions/injection-guard/config.ts");
await check("injection-guard globToRegExp — тот же результат, что диалект ig-full", () => {
	for (const p of PATTERNS) {
		assert.equal(igCfg.globToRegExp(p).source, globToRegExp(p, "ig-full").source, p);
	}
});
await check("text-guard readConfig: DEFAULT_SKIP матчит типовой мусор, живые файлы — нет", () => {
	const dir = mkdtempSync(join(tmpdir(), "glob-tg-"));
	try {
		const cfg = jiti("../extensions/text-guard/config.ts").readConfig(dir);
		const hit = (p) => cfg.skip.some((re) => re.test(p));
		assert(hit("/proj/a/package.json"), "**/*.json должен скипаться");
		assert(hit("/proj/dist/app.min.js"), "**/*.min.* должен скипаться");
		assert(hit("/proj/img/x.png"), "**/*.png должен скипаться");
		assert(!hit("/proj/src/main.ts"), "живой исходник не должен скипаться");
		assert(!hit("/proj/README.md"), "README не должен скипаться");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

const failed = results.filter(([s]) => s === "FAIL").length;
console.log(failed ? `${failed} FAIL` : "всё зелёное");
process.exit(failed ? 1 : 0);
