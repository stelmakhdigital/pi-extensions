/**
 * Контактный лист «референс слева, рендер справа, строка на кадр».
 *
 * Нужен, чтобы судья и человек видели пару бок о бок: сравнение «помню референс»
 * и сравнение двух картинок в одном кадре дают разные вердикты, а второе — настоящее.
 * Рендерит HTML и снимает его playwright (текст подписей рисует браузер, своего
 * шрифта в скрипт не тащим). Пары передаются позиционно: ref, render, ref, render.
 *
 * playwright/chromium — из проверяемого проекта: exit 3 нет пакета, exit 4 не запустился.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { launchChromium, loadPlaywright } from "../../ui-review/scripts/browser.mjs";

const USAGE =
	"usage: node side-by-side.mjs <ref> <render> [<ref> <render> ...] --out compare.png [--cell 560] [--title текст]\n" +
	"       Пары идут позиционно: сначала референс, потом кадр сборки. Строк на выходе — по числу пар.";

function die(message, code = 2) {
	console.error(message);
	process.exit(code);
}

export function parseArgs(argv) {
	const opts = { pairs: [], out: "compare.png", cell: 560, title: "" };
	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const value = argv[++i];
			if (value === undefined) die(`${arg}: нужно значение\n${USAGE}`);
			return value;
		};
		if (arg === "--out") opts.out = next();
		else if (arg === "--cell") {
			const value = Number(next());
			if (!Number.isInteger(value) || value < 120 || value > 1600) die(`--cell: ширина ячейки 120..1600\n${USAGE}`);
			opts.cell = value;
		} else if (arg === "--title") opts.title = next();
		else if (arg.startsWith("-")) die(`неизвестный флаг ${arg}\n${USAGE}`);
		else positional.push(arg);
	}
	if (!positional.length || positional.length % 2) die(positional.length ? `нужно чётное число файлов (пары ref render)\n${USAGE}` : USAGE);
	for (const file of positional) if (!existsSync(file)) die(`нет файла кадра: ${file}`);
	for (let i = 0; i < positional.length; i += 2) opts.pairs.push({ ref: resolve(positional[i]), render: resolve(positional[i + 1]) });
	return opts;
}

const escapeHtml = (value) =>
	String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

/** Ячейка подписана файлом: без подписи через два раунда не узнать, где что. */
export function buildHtml({ pairs, cell, title }) {
	const rows = pairs
		.map(
			(pair, index) => `
	<tr>
		<th class="n">${index + 1}</th>
		<td><figure><img src="${pathToFileURL(pair.ref)}" alt=""><figcaption>${escapeHtml(basename(pair.ref))}</figcaption></figure></td>
		<td><figure><img src="${pathToFileURL(pair.render)}" alt=""><figcaption>${escapeHtml(basename(pair.render))}</figcaption></figure></td>
	</tr>`
		)
		.join("");
	return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>${escapeHtml(title || "Референс и сборка")}</title>
<style>
	body { margin: 0; padding: 16px; background: #fff; color: #111; font: 12px/1.4 ui-monospace, monospace; }
	h1 { font-size: 14px; margin: 0 0 12px; }
	table { border-collapse: collapse; }
	th, td { padding: 6px; vertical-align: top; text-align: left; }
	th.n { width: 2em; color: #666; }
	img { display: block; width: ${cell}px; height: auto; border: 1px solid #ccc; background: #eee; }
	figcaption { margin-top: 4px; color: #555; max-width: ${cell}px; overflow-wrap: anywhere; }
</style></head>
<body><h1>${escapeHtml(title || "Референс и сборка")}</h1><table>${rows}</table></body></html>`;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const pw = await loadPlaywright();
	const browser = await launchChromium(pw);
	const out = resolve(opts.out);
	mkdirSync(dirname(out), { recursive: true });
	const sheet = join(dirname(out), `.sheet-${process.pid}.html`);
	writeFileSync(sheet, buildHtml(opts));

	const context = await browser.newContext({ viewport: { width: opts.cell * 2 + 140, height: 800 }, deviceScaleFactor: 1 });
	const page = await context.newPage();
	await page.goto(pathToFileURL(sheet).href, { waitUntil: "load" });
	await page.evaluate(() => document.fonts.ready);

	// Битый путь к кадру дал бы пустую ячейку, принятую за «так и выглядело».
	const broken = await page.evaluate(() => [...document.images].filter((img) => !img.complete || !img.naturalWidth).length);
	await page.screenshot({ path: out, fullPage: true });
	await browser.close();
	try {
		rmSync(sheet);
	} catch {
		// временный лист переживает прогон только если его не удалось снять; на результат не влияет
	}

	if (broken) die(`в листе ${broken} незагруженных кадров — пути к файлам битые`, 1);
	console.log(`Лист: ${opts.out} · строк: ${opts.pairs.length}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
