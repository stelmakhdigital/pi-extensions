/**
 * Смоук-тест текстов сниппетов: триггер+дельта против скиллов, без пересказов.
 * Запуск: node test/prompt-snippets-content.test.mjs
 */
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

console.log(results.join("\n"));
if (results.some((r) => r.startsWith("FAIL"))) process.exit(1);
