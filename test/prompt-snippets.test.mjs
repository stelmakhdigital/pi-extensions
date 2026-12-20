/**
 * Смоук-тест prompt-snippets: группы (group:), пропуск битых файлов, applyToggle.
 * Запуск: node test/prompt-snippets.test.mjs
 */
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const { parseSnippet, loadSnippets, applyToggle, remainingEnabled } = jiti("../extensions/prompt-snippets/index.ts");

const results = [];
async function check(name, fn) {
	try {
		await fn();
		results.push(`ok   ${name}`);
	} catch (e) {
		results.push(`FAIL ${name}: ${e?.message ?? e}`);
	}
}
function assert(cond, msg) {
	if (!cond) throw new Error(msg);
}
function eq(a, b, msg) {
	const sa = JSON.stringify(a);
	const sb = JSON.stringify(b);
	if (sa !== sb) throw new Error(`${msg}: ${sa} != ${sb}`);
}

// --- parseSnippet ---
await check("parseSnippet читает group", () => {
	const s = parseSnippet("a.md", "---\nname: A\ngroup: design\n---\nТело.");
	assert(s && s.group === "design", "group не распарсен");
});
await check("parseSnippet: пустое group = без группы", () => {
	const s = parseSnippet("a.md", "---\nname: A\ngroup:   \n---\nТело.");
	assert(s && s.group === undefined, `group=${JSON.stringify(s.group)}`);
});
await check("parseSnippet: без frontmatter = null", () => {
	assert(parseSnippet("a.md", "просто текст") === null, "ожидался null");
});
await check("parseSnippet: пустое тело = null", () => {
	assert(parseSnippet("a.md", "---\nname: A\n---\n") === null, "ожидался null");
});
await check("parseSnippet: дефолты placement/order", () => {
	const s = parseSnippet("a.md", "---\nname: A\n---\nТело.");
	assert(s.placement === "append" && s.order === 9999, "дефолты сломаны");
});

// --- loadSnippets(dir) ---
const dir = join(tmpdir(), `pi-snippets-test-${process.pid}`);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "valid.md"), "---\nname: V\ngroup: g\n---\nТело.");
writeFileSync(join(dir, "broken.md"), "нет frontmatter");
writeFileSync(join(dir, "empty.md"), "---\nname: E\n---\n");
await check("loadSnippets(dir): разобранное и skipped", () => {
	const { snippets, skipped } = loadSnippets(dir);
	eq(snippets.map((s) => s.id), ["valid.md"], "список сниппетов");
	eq([...skipped].sort(), ["broken.md", "empty.md"], "skipped");
	assert(snippets[0].group === "g", "group потерян");
});
rmSync(dir, { recursive: true, force: true });

// --- applyToggle ---
const mk = (id, group) => ({ id, name: id, description: "", placement: "append", order: 1, body: "x", group });
const d1 = mk("d1.md", "design");
const d2 = mk("d2.md", "design");
const n1 = mk("n1.md", undefined);

await check("applyToggle: включение гасит соседа по группе", () => {
	const w = new Set([d2.id]);
	applyToggle(w, d1, [d1, d2, n1]);
	eq([...w], ["d1.md"], "ожидается только d1");
});
await check("applyToggle: без группы — соседи не трогаются", () => {
	const w = new Set([d1.id, d2.id]);
	applyToggle(w, n1, [d1, d2, n1]);
	eq([...w].sort(), ["d1.md", "d2.md", "n1.md"], "ожидается все трое");
});
await check("applyToggle: выключение не включает соседей", () => {
	const w = new Set([d1.id]);
	applyToggle(w, d1, [d1, d2]);
	eq([...w], [], "ожидается пусто");
});
await check("applyToggle: сосед исчез с диска — не падает, остаётся как есть", () => {
	const w = new Set([d2.id]);
	applyToggle(w, d1, [d1]); // d2 нет в all — группу его не узнать, выключать нечего
	eq([...w].sort(), ["d1.md", "d2.md"], "ожидается оба (id с неизвестной группой не трогается)");
});
await check("applyToggle: пустая group не является группой", () => {
	const e1 = mk("e1.md", "");
	const e2 = mk("e2.md", "");
	const w = new Set([e2.id]);
	applyToggle(w, e1, [e1, e2]);
	eq([...w].sort(), ["e1.md", "e2.md"], "оба должны остаться");
});

await check("parseSnippet: sticky парсится только из true", () => {
	assert(parseSnippet("a.md", "---\nname: A\nsticky: true\n---\nТело.").sticky === true, "sticky: true");
	assert(parseSnippet("a.md", "---\nname: A\n---\nТело.").sticky === undefined, "без sticky");
	assert(parseSnippet("a.md", "---\nname: A\nsticky: false\n---\nТело.").sticky !== true, "sticky: false");
});
await check("remainingEnabled: после отправки живут только sticky", () => {
	const mk = (id, sticky) => ({ id, name: id, description: "", placement: "append", order: 1, body: "x", sticky });
	const active = [mk("keep.md", true), mk("once.md"), mk("r.md", true)];
	eq([...remainingEnabled(active)].sort(), ["keep.md", "r.md"], "sticky- ids");
	eq([...remainingEnabled([])].length, 0, "пусто");
});

// --- данные реального каталога: взаимоисключающие пары ---
await check("данные: sticky ровно на режимных сниппетах", () => {
	const { snippets } = loadSnippets();
	const sticky = snippets.filter((s) => s.sticky).map((s) => s.id).sort();
	eq(sticky, ["concise.md", "no-git.md", "product-manager.md", "push-ci.md", "russian.md"], "набор sticky");
});
await check("данные: три пары сниппетов с общими группами", () => {
	const { snippets, skipped } = loadSnippets();
	eq(skipped, [], "в репозитории не должно быть неразобранных сниппетов");
	const group = (id) => snippets.find((s) => s.id === id)?.group;
	for (const pair of [
		["design-new.md", "design-improve.md"],
		["insights-run.md", "insights-ledger.md"],
		["feature-gate.md", "diagnose-report.md"],
	]) {
		const g = group(pair[0]);
		assert(g && g === group(pair[1]), `${pair.join("/")}: группы не совпадают (${group(pair[0])} / ${group(pair[1])})`);
	}
});

console.log(results.join("\n"));
if (results.some((r) => r.startsWith("FAIL"))) process.exit(1);
