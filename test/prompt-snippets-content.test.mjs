/**
 * Смоук-тест текстов сниппетов: триггер+дельта против скиллов, без пересказов.
 * Запуск: node test/prompt-snippets-content.test.mjs
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const { loadSnippets } = jiti("../extensions/prompt-snippets/index.ts");

const results = [];
function check(name, fn) {
	try {
		fn();
		results.push(`ok   ${name}`);
	} catch (e) {
		results.push(`FAIL ${name}: ${e?.message ?? e}`);
	}
}
function assert(cond, msg) {
	if (!cond) throw new Error(msg);
}

const { snippets } = loadSnippets();
const bodyOf = (id) => {
	const s = snippets.find((x) => x.id === id);
	assert(s, `нет сниппета ${id}`);
	return s.body;
};
function keepDrop(id, keep, drop, maxBytes) {
	const body = bodyOf(id);
	for (const k of keep) assert(body.toLowerCase().includes(k.toLowerCase()), `${id}: потеряна KEEP-фраза «${k}»`);
	for (const d of drop) assert(!body.includes(d), `${id}: должен быть удалён пересказ «${d}»`);
	const bytes = Buffer.byteLength(body);
	assert(bytes <= maxBytes, `${id}: тело ${bytes} B > ${maxBytes} B`);
}

// design-new: триггер ui-design + уникальная дельта; пересказ скилла удалён
check("design-new — KEEP/DROP/лимит", () =>
	keepDrop(
		"design-new.md",
		[
			"Открой скилл ui-design (прочитай его SKILL.md)",
			"что значит «максимальное качество» для этого экрана — числами",
			"не одним «правильным»: 2–3 эстетических направления",
			"Варианты, различающиеся одним цветом, — это один вариант, а не три",
			"решает выбор пользователя — без ответа не верстай",
			"сверяйся с anti-patterns скилла и докладывай, что изменил против дефолта",
			"Приёмка — замерами, не «выглядит готово»",
			"Минимум два раунда после «первый вариант готов»",
			"Финальный отчёт",
		],
		["lorem", "1000 строк", "фиолетовые градиенты", "три ширины со скриншотами", "fixtures.mjs"],
		1600,
	));

// design-improve: замеры остаются в ui-review, в сниппете — стратегическая дельта
check("design-improve — KEEP/DROP/лимит", () =>
	keepDrop(
		"design-improve.md",
		[
			"Открой скилл ui-review (замеры)",
			"Сначала замеры как есть, потом правки",
			"«стало по-другому», а не «стало лучше»",
			"нравится и не трогается",
			"2–3 различных варианта улучшения",
			"разные стратегии",
			"Один раунд — одно осмысленное изменение",
			"откат раунда целиком",
			"Поведение, семантика разметки и доступность не регрессируют",
			"«Успокоить» или «освежить» без запроса не смей",
			"polish-loop",
			"до/после рядом",
		],
		["трёх ширинах", "SARIF", "мини-превью", "аннотированный"],
		2150,
	));

// insights: знание в скилле, сниппеты — только триггеры без имён скриптов
check("insights-run — триггер без пересказа скилла", () => {
	const body = bodyOf("insights-run.md");
	assert(!/\.py/.test(body), "имена скриптов должны жить в SKILL.md");
	assert(body.includes("Открой скилл session-insights (прочитай его SKILL.md)"), "потерян триггер скилла");
	assert(body.includes(".session-insights/report-"), "потерян путь отчёта");
	assert(body.includes("не править без моего слова"), "потерян гейт конфигов");
	assert(Buffer.byteLength(body) <= 650, `тело ${Buffer.byteLength(body)} B > 650 B`);
});
check("insights-ledger — триггер без пересказа скилла", () => {
	const body = bodyOf("insights-ledger.md");
	assert(!/insights\.py|tools\.py|surface\.py|prune/.test(body), "перечисление скриптов в триггере");
	assert(body.includes("session-insights"), "потерян триггер скилла");
	assert(body.includes("таблица"), "потерян контракт выхода");
	assert(Buffer.byteLength(body) <= 750, `тело ${Buffer.byteLength(body)} B > 750 B`);
});
check("session-insights бандл скилла содержит перенесённые правила", () => {
	// Правила живут в скилле; после выноса методологии в references/
	// ищем по всему бандлу скилла (SKILL.md + references/*).
	const root = new URL("../skills/session-insights/", import.meta.url);
	let skill = readFileSync(new URL("SKILL.md", root), "utf8");
	for (const f of readdirSync(new URL("references/", root))) {
		skill += "\n" + readFileSync(new URL("references/" + f, root), "utf8");
	}
	for (const phrase of ["stopReason", "самозагрязнение", "relative_change"]) {
		assert(skill.includes(phrase), `в скилле нет правила «${phrase}»`);
	}
});

// concise не отменяет отчётные контракты; AGENTS.md не создаётся сам
check("concise — без запрета подробностей", () => {
	const body = bodyOf("concise.md");
	assert(!body.includes("только если спросят"), "«только если спросят» отменяет отчёты plan-reports/design");
});
check("product-manager — AGENTS.md только пополнять", () => {
	const body = bodyOf("product-manager.md");
	assert(!/Создай AGENTS\.md/i.test(body), "императив самосоздания AGENTS.md");
	assert(body.includes("не создавай его без запроса"), "потерян перенесённый запрет");
});

// debugging: триггер на скилл, собранный после RED-протокола
check("debugging — триггер и лимит", () => {
	const s = snippets.find((x) => x.id === "debugging.md");
	assert(s, "нет сниппета debugging.md");
	assert(s.body.includes("Открой скилл debugging (прочитай его SKILL.md)"), "потерян триггер скилла");
	assert(s.body.includes("не видел падения"), "потерян red-green контракт");
	assert(s.body.includes("Три неудачных фикса"), "потерян стоп-гейт");
	assert(s.group === "mode", "должен быть взаимоисключающим с diagnose-report");
	assert(Buffer.byteLength(s.body) <= 500, `тело ${Buffer.byteLength(s.body)} B > 500 B`);
});

console.log(results.join("\n"));
if (results.some((r) => r.startsWith("FAIL"))) process.exit(1);
