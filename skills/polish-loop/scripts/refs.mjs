/**
 * Сбор референсов без MCP и сторонних расширений: список url -> кадры + манифест.
 *
 * Скрипт делает то, ради чего обычно ставят inspo/awwwwards MCP: открывает сайты,
 * снимает их в нужных ширинах и складывает в один каталог с манифестом. Режим съёмки
 * выбирается по домену: страница шота — экраном, живой сайт — целиком.
 * Отличия принципиальные: референс — файл на диске, а не картинка в чужом каталоге,
 * и под каждым обязана появиться строка «берём:» — референс без решения, что из него
 * берётся, в цикл не попадает.
 *
 * playwright/chromium берутся из проверяемого проекта (см. ../ui-review/scripts/browser.mjs):
 * exit 3 — пакета нет, exit 4 — браузер не запустился. Это «среды нет», а не «референсов нет».
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { launchChromium, loadPlaywright } from "../../ui-review/scripts/browser.mjs";

const USAGE =
	"usage: node refs.mjs <url ...> [--out refs] [--widths 1440,375] [--timeout 20000] [--settle 1500] [--max-views 3] [--full | --no-full]\n" +
	"       Режим съёмки выбирается по домену: страница шота — экраном, живой сайт — целиком. MANIFEST.md заполняется руками: «берём:» под каждым кадром.";

/**
 * Галерейные страницы под самим кадром несут мегапиксели комментариев, подписок и
 * подвала: fullPage там даёт бесполезное полотно вместо референса. Живые сайты и
 * продукты, наоборот, интересны прокруткой — там раскладка не в первом экране.
 */
const SHOT_HOSTS = ["dribbble.com", "behance.net", "figma.com", "pinterest.com", "awwwards.com", "recent.design", "siteinspire.com", "refero.design", "uimovement.com", "pageflows.com"];

/** full | viewport; явный флаг главнее доменного правила. */
export function captureMode(url, forced) {
	if (forced === "full" || forced === "viewport") return forced;
	const host = new URL(url).hostname.replace(/^www\./, "");
	return SHOT_HOSTS.some((shot) => host === shot || host.endsWith(`.${shot}`)) ? "viewport" : "full";
}

function die(message, code = 2) {
	console.error(message);
	process.exit(code);
}

export function parseArgs(argv) {
	const opts = { urls: [], out: "refs", widths: [1440, 375], timeout: 20000, settle: 1500, mode: "", maxViews: 3 };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const value = argv[++i];
			if (value === undefined) die(`${arg}: нужно значение\n${USAGE}`);
			return value;
		};
		if (arg === "--out") opts.out = next();
		else if (arg === "--widths") {
			const widths = next()
				.split(",")
				.map((w) => Number(w.trim()))
				.filter((w) => Number.isInteger(w) && w >= 240 && w <= 2560);
			if (!widths.length) die(`${arg}: ширины списком через запятую, например 1440,375\n${USAGE}`);
			opts.widths = widths;
		} else if (arg === "--timeout") {
			const value = Number(next());
			if (!Number.isFinite(value) || value < 1000) die(`--timeout: ожидание загрузки в миллисекундах, от 1000\n${USAGE}`);
			opts.timeout = value;
		} else if (arg === "--settle") {
			const value = Number(next());
			if (!Number.isFinite(value) || value < 0) die(`--settle: ожидание после загрузки в миллисекундах, от 0\n${USAGE}`);
			opts.settle = value;
		} else if (arg === "--max-views") {
			const value = Number(next());
			if (!Number.isInteger(value) || value < 1 || value > 10) die(`--max-views: целое от 1 до 10\n${USAGE}`);
			opts.maxViews = value;
		} else if (arg === "--full") {
			opts.mode = "full";
		} else if (arg === "--no-full") {
			opts.mode = "viewport";
		} else if (arg.startsWith("-")) die(`неизвестный флаг ${arg}\n${USAGE}`);
		else opts.urls.push(arg);
	}
	if (!opts.urls.length) die(USAGE);
	for (const url of opts.urls) {
		if (!/^https?:\/\//.test(url)) die(`url обязан быть http(s): ${url}\n${USAGE}`);
	}
	// Один референс на ширину бессмысленных дублей не даёт; порядок ширин оставляем как задан.
	opts.widths = [...new Set(opts.widths)];
	return opts;
}

/** Имя файла из url: порядковый номер держит порядок, slug опознаёт источник. */
function fileName(url, width, index) {
	const { host, pathname } = new URL(url);
	const slug = `${host.replace(/^www\./, "")}${pathname}`
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 44);
	return `${String(index + 1).padStart(2, "0")}-${slug || "ref"}-${width}.png`;
}

/**
 * Ленивые галереи отдают пустоту, пока их не прокрутили: без этого шага кадр шота —
 * белый прямоугольник. Проходим экранами и возвращаемся наверх.
 */
async function wakeLazy(page, steps) {
	for (let i = 0; i < steps; i++) {
		await page.evaluate(() => window.scrollBy(0, window.innerHeight));
		await page.waitForTimeout(350);
	}
	await page.evaluate(() => window.scrollTo(0, 0));
	await page.waitForTimeout(250);
}

/**
 * Со страницы шота нужен сам шот, а не экран браузера вокруг него: берём самый
 * большой загруженный рисунок. Не нашли — снимаем экран как есть.
 */
async function shotElementHandle(page) {
	return page.evaluateHandle(() => {
		// Превью в сетке — тоже «самый большой рисунок», но брать его вместо сетки глупо:
		// берём элемент, только если это сам шот, а не одна карточка из галереи.
		const min = window.innerWidth * window.innerHeight * 0.3;
		let best = null;
		let area = 0;
		for (const el of document.querySelectorAll("img, video")) {
			const box = el.getBoundingClientRect();
			const loaded = el.tagName === "IMG" ? el.complete && el.naturalWidth > 400 : true;
			if (!loaded || box.width < 300 || box.height < 200) continue;
			const box2 = box.width * box.height;
			if (box2 < min) continue;
			if (box2 > area) {
				area = box.width * box.height;
				best = el;
			}
		}
		return best;
	});
}

export async function capture(browser, url, { width, timeout, settle, full, maxViews }) {
	const viewport = { width, height: 900 };
	const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
	const page = await context.newPage();
	try {
		const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
		// Сеттл, а не networkidle: счётчики и чаты не дают сети замолчать никогда.
		if (settle) await page.waitForTimeout(Math.min(settle, timeout));
		await wakeLazy(page, maxViews);
		let truncated = false;
		let shot = false;
		let buffer;
		if (full) {
			// Целая страница changelog даёт полотно в 20 тысяч пикселей: такой кадр никто
			// не посмотрит, и планка по нему не ставится. Режем по потолку экранов.
			const docHeight = await page.evaluate(() => document.documentElement.scrollHeight);
			const cap = viewport.height * maxViews;
			truncated = docHeight > cap;
			buffer = truncated
				? await page.screenshot({ fullPage: true, clip: { x: 0, y: 0, width, height: cap }, timeout })
				: await page.screenshot({ fullPage: true, timeout });
		} else {
			const element = (await shotElementHandle(page)).asElement();
			if (element) {
				await element.scrollIntoViewIfNeeded();
				shot = true;
				buffer = await element.screenshot({ timeout });
			} else {
				buffer = await page.screenshot({ timeout });
			}
		}
		return { ok: true, status: response?.status() ?? 0, buffer, truncated, shot };
	} catch (e) {
		return { ok: false, error: String(e?.message ?? e).split("\n")[0] };
	} finally {
		await context.close();
	}
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const pw = await loadPlaywright();
	const browser = await launchChromium(pw);
	const out = resolve(process.cwd(), opts.out);
	mkdirSync(out, { recursive: true });

	const rows = [];
	for (const [index, url] of opts.urls.entries()) {
		for (const width of opts.widths) {
			const file = fileName(url, width, index);
			const mode = captureMode(url, opts.mode);
			const result = await capture(browser, url, { width, timeout: opts.timeout, settle: opts.settle, full: mode === "full", maxViews: opts.maxViews });
			if (result.ok) {
				writeFileSync(join(out, file), result.buffer);
				// Кадр-заглушка (403, стена логина, куки-экран) выглядит как кадр референса — помечаем сразу.
				const warn = result.status >= 400 ? ` · HTTP ${result.status}, проверить кадр руками` : "";
				const taken = mode === "full" ? "full" : result.shot ? "шот" : "viewport";
				rows.push({ url, width, file, note: `снят ${taken}${result.truncated ? `, обрезан по ${opts.maxViews} экранам` : ""}${warn}` });
				console.log(`ok   ${width}px ${taken}${result.truncated ? " обрезан" : ""} ${basename(file)}`);
			} else {
				rows.push({ url, width, file: "", note: `НЕ СНЯТ: ${result.error}` });
				console.log(`skip ${width}px ${url}: ${result.error}`);
			}
		}
	}
	await browser.close();

	const manifest = [
		"# Референсы",
		"",
		`Снято ${rows.filter((r) => r.file).length} из ${rows.length} кадров. Каждый кадр обязан называть, что из него берётся, — пустая строка «берём:» значит, что референс ещё не выбран.`,
		"",
		...rows.map((row) =>
			[
				`- ${row.file ? `\`${join(opts.out, row.file)}\`` : `\`${row.url}\``} · ${row.width}px · ${row.note}`,
				row.file ? `  - url: ${row.url}` : "",
				"  - берём: ",
			]
				.filter(Boolean)
				.join("\n")
		),
		"",
	].join("\n");
	writeFileSync(join(out, "MANIFEST.md"), manifest);

	const captured = rows.filter((row) => row.file).length;
	console.log(`\nМанифест: ${join(opts.out, "MANIFEST.md")} · кадров на диске: ${captured}/${rows.length}`);
	if (!captured) die("ни один референс не снят: проверь url и сеть, цикл без референсов не запускается", 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	await main();
}
