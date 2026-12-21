#!/usr/bin/env node
/**
 * Машинная проверка UI: нарушения axe-core, типовые поломки вёрстки, скриншоты по ширинам.
 *
 * Запуск:
 *   node a11y.mjs <url> [--widths 375,768,1440] [--out DIR] [--baseline DIR]
 *                       [--click "css,css"] [--wait MS] [--axe PATH] [--diff-threshold 0.12]
 *                       [--dark] [--reduced-motion] [--zoom N] [--json] [--strict] [--sarif out.sarif]
 *
 * Требует playwright (один раз на проект):
 *   npm i -D playwright && npx playwright install chromium
 *
 * axe-core берётся с CDN; для офлайна — --axe ./node_modules/axe-core/axe.min.js
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { decodePng, diffImages, encodePng } from "./png-diff.mjs";
import { sarifDocument } from "./sarif.mjs";
import { findAxe, launchChromium, loadPlaywright } from "./browser.mjs";

const AXE_CDN = "https://cdn.jsdelivr.net/npm/axe-core@4.10.2/axe.min.js";
const IMPACT_RANK = { minor: 0, moderate: 1, serious: 2, critical: 3 };
// Порог как в pixelmatch: канал должен отличаться больше чем на 12%, иначе шум сжатия
// и антиалиасинг считаются изменением.
const DEFAULT_THRESHOLD = 0.12;

function usage(msg) {
	if (msg) console.error(`a11y.mjs: ${msg}`);
	console.error(
		"usage: node a11y.mjs <url> [--widths 375,768,1440] [--out DIR] [--baseline DIR] [--click \"css,css\"] [--wait MS] [--axe PATH] [--diff-threshold 0.12] [--dark] [--reduced-motion] [--zoom N] [--json] [--strict] [--sarif out.sarif]"
	);
	process.exit(2);
}

/** Флаги с значением и флаги-переключатели; неизвестное имя — сразу usage, а не « съест следующий аргумент». */
const VALUE_FLAGS = new Set(["--widths", "--out", "--baseline", "--axe", "--wait", "--click", "--diff-threshold", "--zoom", "--sarif"]);
const SWITCH_FLAGS = new Set(["--json", "--strict", "--dark", "--reduced-motion"]);

function parseArgs(argv) {
	const opts = { widths: [375, 768, 1440], wait: 500, clicks: [], threshold: DEFAULT_THRESHOLD };
	const args = [...argv];
	opts.url = args.shift();
	while (args.length) {
		const flag = args.shift();
		if (SWITCH_FLAGS.has(flag)) {
			opts[flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
			continue;
		}
		if (!VALUE_FLAGS.has(flag)) usage(`неизвестный флаг ${flag}`);
		const value = args.shift();
		if (value === undefined || value.startsWith("--")) usage(`${flag} требует значение`);
		switch (flag) {
			case "--widths": opts.widths = value.split(",").map((n) => Number.parseInt(n, 10)).filter(Number.isFinite); break;
			case "--out": opts.out = value; break;
			case "--baseline": opts.baseline = value; break;
			case "--axe": opts.axe = value; break;
			case "--sarif": opts.sarif = value; break;
			case "--wait": opts.wait = Number.parseInt(value, 10); break;
			case "--click": opts.clicks = value.split(",").map((s) => s.trim()).filter(Boolean); break;
			case "--diff-threshold":
				opts.threshold = Number.parseFloat(value);
				if (!Number.isFinite(opts.threshold) || opts.threshold <= 0 || opts.threshold > 1) usage("--diff-threshold — число от 0 до 1");
				break;
			case "--zoom":
				opts.zoom = Number.parseFloat(value);
				if (!Number.isFinite(opts.zoom) || opts.zoom <= 1 || opts.zoom > 4) usage("--zoom — число от 1 до 4");
				break;
		}
	}
	if (opts.url?.startsWith("--")) usage(`первым аргументом нужен url, получен флаг ${opts.url}`);
	if (!opts.url || !/^(https?|file):\/\//.test(opts.url)) usage("нужен http(s):// или file:// url");
	if (!opts.widths.length) usage("--widths пустой");
	opts.out ??= join("ui-review", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
	return opts;
}
/** Проверки, которые решаются в браузере. Возвращает плоский объект под формат отчёта. */
function probe() {
	const sel = (el) => {
		const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
		return el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "") + (cls ? `.${cls}` : "");
	};
	const box = (el) => el.getBoundingClientRect();
	const visible = (el) => {
		const cs = getComputedStyle(el);
		return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
	};
	const hasOwnText = (el) =>
		[...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 2);
	const cs2 = (el) => getComputedStyle(el);

	const doc = document.documentElement;
	const vw = Math.max(doc.clientWidth, window.innerWidth || 0);
	const f = {
		title: document.title,
		lang: document.documentElement.getAttribute("lang") || "",
		hscroll: doc.scrollWidth > vw + 1 ? doc.scrollWidth : 0,
		overflow: [],
		tiny_font: [],
		small_target: [],
		contrast: [],
		contrast_checked: 0,
		contrast_skipped: { disabled: 0, фон: 0 },
		broken_img: [],
		dead_link: [],
		deep_z: [],
		non_swappable: [],
		fonts: { loaded: 0, failed: 0, families: [], no_display_swap: 0 },
		css: { transition_all: 0, will_change: [], reduced_motion: false, contrast_media: false },
		hidden_text: [],
		viewport: "",
	};

	// «reduced-motion оставил контент невидимым»: текстовые блоки первого вьюпорта с opacity 0 / visibility hidden.
	// display:none не считаем — это структура, а не незавершённый reveal.
	for (const el of document.querySelectorAll("body *")) {
		if (f.hidden_text.length >= 8) break;
		const cs = cs2(el);
		if (cs.display === "none" || !hasOwnText(el)) continue;
		if (cs.visibility !== "hidden" && Number(cs.opacity) > 0) continue;
		const r = box(el);
		if (r.width === 0 || r.height === 0) continue;
		if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) continue;
		const txt = [...el.childNodes].map((n) => n.textContent).join("").trim().slice(0, 30);
		f.hidden_text.push(`${sel(el)} «${txt}» opacity:${cs.opacity} visibility:${cs.visibility}`);
	}

	// Правило про вьюпорт имеет смысл только когда страница правда шире экрана.
	// Схлопнутые ящики, уезжающие панели и листы на transform'ах стоят за краем
	// намеренно: без этой проверки один экран давал ~90 «вылезает за вьюпорт» при
	// отсутствующей горизонтальной прокрутке.
	const hScroll = document.documentElement.scrollWidth > vw + 1;
	if (hScroll) f.overflow.push(`страница шире вьюпорта: scrollWidth ${document.documentElement.scrollWidth} при ${vw} (проверить min-width: 0 у детей flex/grid)`);

	for (const el of document.querySelectorAll("body *")) {
		if (!visible(el)) continue;
		const r = box(el);
		if (r.width === 0 && r.height === 0) continue;

		// элемент вылез за вьюпорт, а внутри него уже никто не вылезает: это он сам (typical min-width: 0)
		if (hScroll && (r.right > vw + 1 || r.left < -1)) {
			const childOverflows = [...el.children].some((k) => {
				const kr = box(k);
				return kr.right > vw + 1 || kr.left < -1;
			});
			if (!childOverflows) f.overflow.push(`${sel(el)} ${Math.round(r.width)}px при вьюпорте ${vw}px`);
		}

		const size = Number.parseFloat(getComputedStyle(el).fontSize);
		if (size && size < 12 && hasOwnText(el)) f.tiny_font.push(`${sel(el)} ${size}px`);

		const clickable = el.matches("a[href],button,input,select,summary,[role=button],[role=link],[role=checkbox],[role=tab]");
		if (clickable && (r.width < 24 || r.height < 24)) f.small_target.push(`${sel(el)} ${Math.round(r.width)}x${Math.round(r.height)}px`);

		const pos = cs2(el);

		// «медиа без размеров»: layout знает бокс заранее, только заданы атрибуты width И height
		// либо в computed style есть aspect-ratio (не только в inline style="").
		// tagName HTML-элементов заглавный — матч без учёта регистра.
		if (/^(img|iframe|video|embed|object)$/i.test(el.tagName) && !(el.getAttribute("width") && el.getAttribute("height"))) {
			if (!pos.aspectRatio || pos.aspectRatio === "auto") f.non_swappable.push(sel(el));
		}
		if (/^(fixed|absolute|sticky)$/.test(pos.position) && Number.parseInt(pos.zIndex, 10) > 1000) {
			f.deep_z.push(`${sel(el)} z-index ${pos.zIndex}`);
		}
	}

	// Контраст по WCAG: свой расчёт, потому что axe по умолчанию не смотрит на текст внутри
	// картинного/градиентного фона и вообще пропускает часть случаев. Фактический пиксель
	// страницы не читается, поэтому фон собирается по ancestor chain с пресетом альфы;
	// фон с картинкой или градиентом помечается как пропущенный, а не как «прошёл».
	const rgba = (value) => {
		const m = /rgba?\(([^)]+)\)/.exec(value);
		if (!m) return null;
		const parts = m[1].split(/[,\s/]+/).filter((x) => x !== "").map(Number);
		return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
	};
	const lum = ([r, g, b]) => {
		const f2 = (v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
		return 0.2126 * f2(r) + 0.7152 * f2(g) + 0.0722 * f2(b);
	};
	const over = (fg, bg) => [
		fg[0] * fg[3] + bg[0] * (1 - fg[3]),
		fg[1] * fg[3] + bg[1] * (1 - fg[3]),
		fg[2] * fg[3] + bg[2] * (1 - fg[3]),
	];
	const backgroundOf = (el) => {
		let bg = [255, 255, 255];
		for (let node = el; node; node = node.parentElement) {
			const cs = cs2(node);
			if (cs.backgroundImage !== "none") return { skip: "фон картинкой или градиентом" };
			const c = rgba(cs.backgroundColor);
			if (!c || c[3] === 0) continue;
			bg = over(c, [...bg, 1]);
			if (c[3] === 1) break;
			if (node === document.documentElement || node === document.body) break;
		}
		return { bg };
	};
	const ownText = (el) =>
		[...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(" ").trim();

	for (const el of document.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,a,button,label,td,th,span,small,time,figcaption,summary")) {
		const text = ownText(el);
		if (!text) continue;
		const cs = cs2(el);
		const r = box(el);
		if (r.width === 0 || r.height === 0 || cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) < 0.05) continue;
		if (el.disabled === true || el.getAttribute("aria-disabled") === "true") {
			f.contrast_skipped.disabled++;
			continue;
		}
		const bgInfo = backgroundOf(el);
		if (bgInfo.skip) {
			f.contrast_skipped["фон"]++;
			continue;
		}
		if (Number(cs.opacity) < 1) {
			f.contrast_skipped["фон"]++;
			continue; // просвечивающий родитель меняет и текст, и фон: расчёт по color/bg тут врёт
		}
		const fgRaw = rgba(cs.color);
		if (!fgRaw || fgRaw[3] === 0) continue;
		const fg = fgRaw[3] < 1 ? over(fgRaw, [...bgInfo.bg, 1]) : fgRaw;
		const l1 = lum(fg);
		const l2 = lum(bgInfo.bg);
		const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
		const size = Number.parseFloat(cs.fontSize) || 0;
		const weight = Number.parseInt(cs.fontWeight, 10) || 400;
		const required = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5;
		f.contrast_checked++;
		if (ratio < required && f.contrast.length < 15) {
			f.contrast.push(`"${text.slice(0, 40)}" ${ratio.toFixed(2)}:1 при нужных ${required}:1 — ${sel(el)}`);
		}
	}

	for (const img of document.querySelectorAll("img")) {
		if (img.complete && img.naturalWidth === 0) f.broken_img.push(`${sel(img)} src=${img.getAttribute("src") || "(пусто)"}`);
	}
	for (const link of document.querySelectorAll('a')) {
		const href = link.getAttribute("href");
		if ((href === null || href === "#" || href === "") && ownText(link)) f.dead_link.push(`${sel(link)} "${ownText(link).slice(0, 30)}"`);
	}

	if (document.fonts) {
		const families = new Set();
		for (const face of document.fonts) {
			if (face.status === "loaded") f.fonts.loaded++;
			if (face.status === "error") f.fonts.failed++;
			if (face.family) families.add(face.family.replace(/^["']|["']$/g, ""));
			if (!face.display || face.display === "auto") f.fonts.no_display_swap++;
		}
		f.fonts.families = [...families].slice(0, 6);
	}

	// transition: all в cssText не найти: Chromium сериализует `transition: all .3s` как `transition: 0.3s`,
	// поэтому берем specified value из rule.style и обходим вложенные правила (@media, @supports) рекурсивно.
	const walkRules = (rules) => {
		for (const rule of rules || []) {
			if (rule.style) {
				if (rule.style.getPropertyValue("transition-property") === "all") f.css.transition_all++;
				const wc = rule.style.getPropertyValue("will-change");
				if (wc) f.css.will_change.push(wc);
			}
			const cond = rule.conditionText || (rule.media && rule.media.mediaText) || "";
			if (/prefers-reduced-motion/.test(cond)) f.css.reduced_motion = true;
			if (/prefers-contrast|prefers-reduced-transparency/.test(cond)) f.css.contrast_media = true;
			if (rule.cssRules) walkRules(rule.cssRules);
		}
	};
	for (const sheet of document.styleSheets) {
		try {
			walkRules(sheet.cssRules);
		} catch {
			/* сторонняя таблица стилей: cssRules недоступен */
		}
	}

	const meta = document.querySelector('meta[name="viewport"]');
	f.viewport = meta ? meta.getAttribute("content") || "" : "(нет meta viewport)";
	return f;
}

async function runAxe(page, axePath) {
	if (axePath) await page.addScriptTag({ path: axePath });
	else await page.addScriptTag({ url: AXE_CDN });
	return page.evaluate(async () => {
		const res = await window.axe.run(document, { resultTypes: ["violations"] });
		return res.violations.map((v) => ({
			impact: v.impact,
			id: v.id,
			help: v.help,
			nodes: v.nodes
				.slice(0, 5)
				.map((n) => ({ target: n.target.join(" "), summary: (n.failureSummary || "").replace(/\s+/g, " ").slice(0, 200) })),
		}));
	});
}

function sha256(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
}

/**
 * Сравнение кадра с baseline: совпали хеши — decoding не нужен; различаются — побитовый
 * diff и размеченный PNG, чтобы было видно, что именно сдвинулось, а не только «что-то».
 */
function compareWithBaseline(baselineFile, currentFile, diffFile, threshold) {
	if (sha256(baselineFile) === sha256(currentFile)) return { same: true, baseline: baselineFile };
	try {
		const result = diffImages(decodePng(readFileSync(baselineFile)), decodePng(readFileSync(currentFile)), threshold);
		if (result.sizeDiff) return { sizeDiff: result.sizeDiff, baseline: baselineFile };
		writeFileSync(diffFile, encodePng(result.image));
		return {
			baseline: baselineFile,
			diffFile,
			changed: result.changed,
			percent: (100 * result.changed) / result.total,
		};
	} catch (e) {
		// PNG не разобран (палитра, 16 бит, interlace) — остаётся факт «отличается»
		return { baseline: baselineFile, changed: -1, note: `${e?.message ?? e}` };
	}
}

/** Нарушения axe уровня moderate и выше — по ним решает --strict. */
function worstViolations(pages) {
	return pages.flatMap((p) => p.violations.filter((v) => (IMPACT_RANK[v.impact] ?? 0) >= 1));
}

function report(opts, pages) {
	const lines = [];
	const worst = worstViolations(pages);
	lines.push(`# ui-check ${opts.url}`);
	const cond = [opts.dark && "color-scheme: dark", opts.reducedMotion && "prefers-reduced-motion: reduce", opts.zoom && `zoom ${opts.zoom}x`].filter(Boolean);
	lines.push(`условия: ${cond.length ? cond.join(", ") : "светлая тема, движение не ограничено, zoom 1x"}; ширины: ${pages.map((p) => p.width).join(", ")}`);

	for (const p of pages) {
		// Незагруженная страница — не «нарушений 0», а «не проверено»: проход с ошибкой не должен выглядеть успехом.
		lines.push(`\n## ${p.width}px — ${p.error ? "НЕ ПРОВЕРЕНО" : `нарушений axe: ${p.violations.length}`}`);
		if (p.error) {
			lines.push(`ошибка прогона: ${p.error}`);
			continue;
		}
		for (const v of p.violations) {
			lines.push(`- [${v.impact}] ${v.id} — ${v.help}`);
			for (const n of v.nodes) lines.push(`    ${n.target}${n.summary ? ` :: ${n.summary.replace(/\s+/g, " ")}` : ""}`);
		}
		const f = p.findings;
		if (f) {
			if (!f.lang) lines.push("- нет `<html lang>`");
			if (f.hscroll) lines.push(`- горизонтальный скролл: scrollWidth ${f.hscroll} > вьюпорт ${p.width}`);
			for (const o of f.overflow) lines.push(`- вылезает за вьюпорт: ${o} (проверить min-width: 0 у детей flex/grid)`);
			for (const t of f.tiny_font) lines.push(`- шрифт меньше 12px: ${t}`);
			for (const t of f.small_target) lines.push(`- кликабельная цель меньше 24px: ${t}`);
			for (const c of f.contrast) lines.push(`- контраст ниже AA: ${c}`);
			if (f.contrast_checked) lines.push(`- контраст: проверено ${f.contrast_checked} текстовых узлов, пропущено disabled ${f.contrast_skipped.disabled}, фон с картинкой/градиентом ${f.contrast_skipped["фон"]}`);
			for (const i of f.broken_img) lines.push(`- не загрузилась картинка: ${i}`);
			for (const l of f.dead_link) lines.push(`- ссылка без назначения: ${l}`);
			for (const z of f.deep_z) lines.push(`- z-index больше 1000: ${z} (заведи шкалу)`);
			for (const n of f.non_swappable.slice(0, 8)) lines.push(`- медиа без размеров и aspect-ratio: ${n} (skip=нижний контент) — добавь width/height или aspect-ratio и loading="lazy"`);
			if (f.fonts.families.length) lines.push(`- шрифты: ${f.fonts.families.join(", ")}; загружено ${f.fonts.loaded}, с ошибкой ${f.fonts.failed}, без font-display: swap ${f.fonts.no_display_swap}`);
			if (f.css.transition_all) lines.push(`- transition: all в ${f.css.transition_all} правилах — перечисляй свойства явно`);
			if (f.css.will_change.length) lines.push(`- will-change: ${[...new Set(f.css.will_change)].join(", ")} — только на слоях, которые реально дёргаются`);
			if (!f.css.reduced_motion) lines.push("- нет prefers-reduced-motion (анимации не отключаются)");
			if (!f.css.contrast_media) lines.push("- нет prefers-contrast / prefers-reduced-transparency");
			if (/user-scalable\s*=\s*no|maximum-scale\s*=\s*1/.test(f.viewport)) lines.push(`- viewport блокирует зум: ${f.viewport}`);
			else lines.push(`- viewport: ${f.viewport}`);
			if (opts.reducedMotion) {
				for (const h of f.hidden_text) lines.push(`- под prefers-reduced-motion текст остался невидимым: ${h}`);
				if (!f.hidden_text.length) lines.push("- prefers-reduced-motion: невидимых текстовых блоков в первом вьюпорте нет");
			}
		}
		lines.push(`- скриншот: ${p.screenshot}`);
		const b = p.baseline;
		if (b?.same) lines.push(`  baseline ${b.baseline}: кадр не изменился`);
		else if (b?.sizeDiff) lines.push(`  baseline ${b.baseline}: размеры разные (${b.sizeDiff}) — побитовое сравнение невозможно`);
		else if (b?.changed >= 0) lines.push(`  baseline ${b.baseline}: изменилось ${b.percent.toFixed(2)}% пикселей (${b.changed}) при пороге ${opts.threshold}, diff: ${b.diffFile}`);
		else if (b?.changed < 0) lines.push(`  baseline ${b.baseline}: отличается, diff недоступен (${b.note})`);
		else if (b?.baseline) lines.push(`  baseline: ${b.baseline}`);
	}

	if (opts.baseline) lines.push("\nКрасным в *-diff.png залиты изменившиеся пиксели: прочитай diff-кадр и скажи, что изменилось по делу.");
	const invisible = opts.reducedMotion ? pages.reduce((n, p) => n + (p.findings?.hidden_text?.length || 0), 0) : 0;
	if (invisible) lines.push(`\nНевидимого под prefers-reduced-motion текста: ${invisible} — это blocker, правь reveal.`);
	if (pages.some((p) => p.error)) lines.push("\nЕсть ширины без проверки — результат не считается чистым, exit 1.");
	else if (!worst.length) lines.push("\nНарушений axe moderate+ нет. Глазами всё равно смотри: иерархию, плотность, состояния данных.");
	console.log(lines.join("\n"));
	return worst.length || invisible || pages.some((p) => p.error) ? 1 : 0;
}

/**
 * Те же находки, что в текстовом отчёте, в SARIF 2.1.0 — для code scanning в CI.
 * У находок рендера нет файла и строки: у уязвимого места адрес страницы, селектор в тексте.
 */
function sarifFromPages(opts, pages) {
	const rules = new Map();
	const results = [];
	const add = (ruleId, level, message, description) => {
		if (!rules.has(ruleId)) rules.set(ruleId, { id: ruleId, shortDescription: description ?? ruleId, level });
		results.push({ ruleId, level, message, uri: opts.url });
	};
	const axeLevel = (impact) => (impact === "critical" || impact === "serious" ? "error" : impact === "moderate" ? "warning" : "note");

	for (const p of pages) {
		if (p.error) {
			add("ui/unchecked-width", "error", `${p.width}px не проверено: ${p.error}`, "ширина не проверена прогоном — это не прошедшая проверка");
			continue;
		}
		for (const v of p.violations) {
			const nodes = v.nodes.map((n) => n.target).join(", ");
			add(`axe/${v.id}`, axeLevel(v.impact), `${p.width}px: ${v.help}${nodes ? ` — ${nodes}` : ""}`, `axe-core: ${v.id}`);
		}
		const f = p.findings;
		if (!f) continue;
		const at = (text) => `${p.width}px: ${text}`;
		if (!f.lang) add("ui/no-html-lang", "warning", at("нет `<html lang>`"), "страница без lang");
		if (f.hscroll) add("ui/horizontal-scroll", "error", at(`scrollWidth ${f.hscroll} > вьюпорт ${p.width}`), "горизонтальный скролл");
		for (const o of f.overflow) add("ui/overflow", "error", at(`вылезает за вьюпорт: ${o}`), "элемент шире вьюпорта");
		for (const t of f.tiny_font) add("ui/tiny-font", "warning", at(`шрифт меньше 12px: ${t}`), "шрифт меньше 12px");
		for (const t of f.small_target) add("ui/small-target", "warning", at(`кликабельная цель меньше 24px: ${t}`), "цель клика меньше 24px");
		for (const c of f.contrast) add("ui/contrast", "error", at(`контраст ниже AA: ${c}`), "контраст ниже AA по WCAG");
		for (const i of f.broken_img) add("ui/broken-img", "warning", at(`не загрузилась картинка: ${i}`), "картинка не загрузилась");
		for (const l of f.dead_link) add("ui/dead-link", "warning", at(`ссылка без назначения: ${l}`), "ссылка без назначения");
		for (const z of f.deep_z) add("ui/deep-z", "note", at(`z-index больше 1000: ${z}`), "z-index вне шкалы");
		for (const n of f.non_swappable) add("ui/media-no-size", "note", at(`медиа без размеров и aspect-ratio: ${n}`), "медиа без размеров — нижний контент отсекается");
		if (f.fonts.failed) add("ui/font-load-error", "warning", at(`шрифтов с ошибкой загрузки: ${f.fonts.failed}`), "веб-шрифт не загрузился");
		if (f.css.transition_all) add("ui/transition-all", "warning", at(`transition: all в ${f.css.transition_all} правилах`), "transition: all");
		if (f.css.will_change.length) add("ui/will-change", "note", at(`will-change: ${[...new Set(f.css.will_change)].join(", ")}`), "will-change без адресного слоя");
		if (!f.css.reduced_motion) add("ui/no-reduced-motion", "warning", at("нет prefers-reduced-motion"), "анимации не отключаются");
		if (/user-scalable\s*=\s*no|maximum-scale\s*=\s*1/.test(f.viewport)) add("ui/viewport-no-zum", "error", at(`viewport блокирует зум: ${f.viewport}`), "зум заблокирован");
		for (const h of f.hidden_text ?? []) add("ui/hidden-under-reduced-motion", "error", at(`под prefers-reduced-motion текст невидим: ${h}`), "контент пропал под prefers-reduced-motion");
		const b = p.baseline;
		if (b?.changed > 0) add("ui/baseline-changed", "warning", at(`с baseline изменилось ${b.percent.toFixed(2)}% пикселей (${b.changed}), diff: ${b.diffFile}`), "кадр отличается от baseline");
		else if (b?.sizeDiff) add("ui/baseline-size-diff", "warning", at(`размеры кадра и baseline разные (${b.sizeDiff})`), "побитовое сравнение невозможно");
	}
	return sarifDocument({ name: "ui-a11y", informationUri: "https://github.com/stelmakhdigital/pi-extensions" }, [...rules.values()], results);
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	mkdirSync(opts.out, { recursive: true });
	const pw = await loadPlaywright();
	const browser = await launchChromium(pw);
	const context = await browser.newContext({
		colorScheme: opts.dark ? "dark" : "light",
		reducedMotion: opts.reducedMotion ? "reduce" : "no-preference",
	});
	const page = await context.newPage();

	const axePath = findAxe(opts.axe);
	if (opts.axe && !axePath) usage(`--axe: файл не найден: ${opts.axe}`);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const pages = [];
	// Скриншоты каждого состояния в своё имя: тёмная тема не должна сравниться со светлым baseline.
	const suffix = `${opts.dark ? "-dark" : ""}${opts.reducedMotion ? "-rm" : ""}${opts.zoom ? `-x${opts.zoom}` : ""}`;

	for (const width of opts.widths) {
		const rec = { width };
		try {
			await page.setViewportSize({ width, height: Math.round(width * 1.6) });
			await page.goto(opts.url, { waitUntil: "load", timeout: 30000 });
			// shortcut: CSS zoom вместо приближения браузера — reflow и переполнение даёт те же,
			// а dppx и растровые ресурсы не меняются; апгрейд — CDP Emulation.deviceScaleFactor, когда понадобится мерить чёткость.
			if (opts.zoom) await page.addStyleTag({ content: `html{zoom:${opts.zoom}}` });
			for (const selector of opts.clicks) {
				await page.click(selector, { timeout: 5000 }).catch(() => {});
			}
			if (opts.wait) await page.waitForTimeout(opts.wait);
			rec.violations = await runAxe(page, axePath);
			rec.findings = await page.evaluate(probe);
			rec.screenshot = join(opts.out, `${width}${suffix}.png`);
			await page.screenshot({ path: rec.screenshot, fullPage: true });
			if (opts.baseline) {
				const baselineFile = join(opts.baseline, `${width}${suffix}.png`);
				rec.baseline = existsSync(baselineFile)
					? compareWithBaseline(baselineFile, rec.screenshot, join(opts.out, `${width}-diff.png`), opts.threshold)
					: { baseline: `${baselineFile} (нет файла)` };
			}
		} catch (e) {
			rec.error = `${e?.message ?? e}`;
			rec.violations = [];
			writeFileSync(join(opts.out, `${width}-error.txt`), `${opts.url} ${stamp}\n${rec.error}\n`);
		}
		pages.push(rec);
	}

	await browser.close();

	const moderatePlus = worstViolations(pages).length;
	const unverifiable = pages.some((p) => !p.violations || p.error);
	const invisible = opts.reducedMotion ? pages.reduce((n, p) => n + (p.findings?.hidden_text?.length || 0), 0) : 0;
	if (opts.json) console.log(JSON.stringify({ url: opts.url, out: opts.out, moderatePlus, unverifiable, pages }, null, 1));
	else report(opts, pages);
	if (opts.sarif) {
		writeFileSync(opts.sarif, JSON.stringify(sarifFromPages(opts, pages), null, 2));
		if (!opts.json) console.log(`SARIF: ${opts.sarif}`);
	}
	// Непроверившаяся ширина валит прогон всегда: «не увидели» не бывает успешным исходом.
	process.exit(unverifiable || invisible || (opts.strict && moderatePlus > 0) ? 1 : 0);
}

export { parseArgs, probe, report, runAxe, sarifFromPages, worstViolations };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	await main();
}
