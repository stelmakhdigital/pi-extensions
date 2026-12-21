/**
 * Смоук-тест ask_user_question: регистрация, состояния «нет UI / отмена /
 * ответ» и главное — что отмена хода (abort) не оставляет висящий вопрос.
 * Запуск: node test/ask-user-question.test.mjs
 */
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

import { isolateGuardEnv } from "./env.mjs";
isolateGuardEnv();

const jiti = createJiti(fileURLToPath(import.meta.url));
const mod = jiti("../extensions/ask-user-question/index.ts");
const ask = mod.default ?? mod;

const results = [];
async function check(name, fn) {
	try {
		await fn();
		results.push(`ok   ${name}`);
	} catch (e) {
		results.push(`FAIL ${name}: ${e?.message ?? e}`);
	}
}

/** Стаб pi: registerTool сохраняет определение инструмента. */
function makePi() {
	const tool = {};
	return {
		tool,
		registerTool(def) {
			Object.assign(tool, def);
		},
		registerFlag() {},
		registerCommand() {},
		on() {},
		getFlag: () => undefined,
	};
}

const theme = { fg: (_c, t) => t, bold: (t) => t };
/** ctx с ui.custom, который «отвечает» переданным способом. */
function makeCtx({ answer = null, hang = false, ui = true } = {}) {
	return {
		hasUI: ui,
		mode: "tui",
		ui: {
			theme,
			setStatus() {},
			notify() {},
			custom(_factory) {
				return new Promise((resolve) => {
					if (hang) return; // вопрос «открыт и waits» — спасает только abort
					setTimeout(() => resolve(answer), 0);
				});
			},
			editor() {
				return new Promise((resolve) => setTimeout(() => resolve(answer ?? undefined), 0));
			},
		},
		isProjectTrusted: () => true,
	};
}

const Q = { question: "Какой путь?", options: [{ label: "A" }, { label: "B" }] };
const details = (r) => r?.details;

const pi = makePi();
ask(pi);

await check("инструмент зарегистрирован под именем ask_user_question", async () => {
	if (pi.tool.name !== "ask_user_question") throw new Error("имя: " + pi.tool.name);
	if (typeof pi.tool.execute !== "function") throw new Error("нет execute");
});

await check("без UI — честный ответ «интерактив недоступен»", async () => {
	const r = await pi.tool.execute("t1", Q, undefined, undefined, makeCtx({ ui: false }));
	if (!JSON.stringify(details(r)).includes("unavailable")) throw new Error("не unavailable: " + JSON.stringify(r?.details));
	if (!/UI/.test(JSON.stringify(r.content))) throw new Error("в тексте нет причины: " + JSON.stringify(r.content));
});

await check("сигнал уже взведён — вопрос не показывается", async () => {
	const ac = new AbortController();
	ac.abort();
	let shown = false;
	const ctx = makeCtx({ answer: { type: "option", label: "A", value: "A" } });
	const orig = ctx.ui.custom;
	ctx.ui.custom = (f) => {
		shown = true;
		return orig(f);
	};
	await pi.tool.execute("t2", Q, ac.signal, undefined, ctx);
	if (shown) throw new Error("вопрос показали после abort");
});

await check("abort посреди открытого вопроса завершает вызов", async () => {
	const ac = new AbortController();
	const ctx = makeCtx({ hang: true }); // select навсегда открыт
	const pending = pi.tool.execute("t3", Q, ac.signal, undefined, ctx);
	setTimeout(() => ac.abort(), 10);
	const r = await Promise.race([
		pending,
		new Promise((_, rej) => setTimeout(() => rej(new Error("висит: abort не завершил вызов")), 2000)),
	]);
	if (!JSON.stringify(details(r)).includes("cancelled")) throw new Error("не cancelled: " + JSON.stringify(r?.details));
});

await check("ответ вариант — в content и в details", async () => {
	const ctx = makeCtx({ answer: { type: "option", label: "A", value: "A" } });
	const r = await pi.tool.execute("t4", Q, undefined, undefined, ctx);
	const text = JSON.stringify(r.content);
	if (!text.includes("A")) throw new Error("ответ не в content: " + text);
	if (!JSON.stringify(details(r)).includes("answered")) throw new Error("details: " + JSON.stringify(r.details));
});

await check("отказ (done(null)) — cancelled, не ошибка", async () => {
	const r = await pi.tool.execute("t5", Q, undefined, undefined, makeCtx({ answer: null }));
	if (!JSON.stringify(details(r)).includes("cancelled")) throw new Error("не cancelled: " + JSON.stringify(r.details));
});

await check("свободный текст (без options) идёт через editor", async () => {
	const r = await pi.tool.execute("t6", { question: "Что?" }, undefined, undefined, makeCtx({ answer: "вот так" }));
	if (!JSON.stringify(r.content).includes("вот так")) throw new Error("текста нет: " + JSON.stringify(r.content));
});

// --- withAbort: юнит ---
await check("withAbort: без сигнала — прокидывает значение", async () => {
	if ((await mod.withAbort(Promise.resolve(5))) !== 5) throw new Error("значение потеряно");
});

await check("withAbort: отклонение прокидывается, а не глотается", async () => {
	let threw = false;
	try {
		await mod.withAbort(Promise.reject(new Error("сбой UI")), new AbortController().signal);
	} catch {
		threw = true;
	}
	if (!threw) throw new Error("ошибка проглочена");
});

await check("withAbort: abort во время ожидания даёт undefined", async () => {
	const ac = new AbortController();
	const p = mod.withAbort(new Promise(() => {}), ac.signal);
	ac.abort();
	if ((await p) !== undefined) throw new Error("abort не заверши undefined");
});

// --- попап в коротком терминале: список должен прокручиваться, а не обрезаться ---

const KEYS = { up: "\x1b[A", down: "\x1b[B", end: "\x1b[F", home: "\x1b[H", pageDown: "\x1b[6~" };

/** ctx, который отдаёт компонент наружу: его можно рендерить и «нажимать» клавиши. */
function makePopupCtx(rows) {
	const ctx = makeCtx();
	ctx.ui.custom = (factory) =>
		new Promise((resolve) => {
			ctx.popup = factory({ terminal: { rows, columns: 60 }, requestRender() {} }, theme, null, (r) => resolve(r));
			ctx.close = () => resolve(null); // освободить общий UI-мьютекс до следующего попапа
		});
	return ctx;
}
const popupLines = (ctx, width = 60) => ctx.popup.render(width).join("\n");
const settle = () => new Promise((r) => setImmediate(r));
const MANY = { question: "Выбери вариант", options: Array.from({ length: 8 }, (_, i) => ({ label: "вар" + (i + 1) })) };

await check("один вариант в коротком окне: попап влезает в терминал, хвост прокручивается", async () => {
	const rows = 12;
	const ctx = makePopupCtx(rows);
	void pi.tool.execute("p1", MANY, undefined, undefined, ctx);
	await settle();
	let text = popupLines(ctx);
	if (ctx.popup.render(60).length > rows) throw new Error("попап выше терминала: " + ctx.popup.render(60).length);
	if (!/вар1/.test(text) || /вар8/.test(text)) throw new Error("стартовое окно: " + text);
	if (!/↓ ещё \d+/.test(text)) throw new Error("нет подсказки прокрутки: " + text);
	ctx.popup.handleInput(KEYS.end);
	text = popupLines(ctx);
	if (!/вар8|Другое/.test(text)) throw new Error("End не докрутил до хвоста: " + text);
	if (!/↑ ещё \d+/.test(text)) throw new Error("нет подсказки «выше»: " + text);
	ctx.popup.handleInput(KEYS.home);
	if (!/вар1/.test(popupLines(ctx))) throw new Error("Home не вернулся: " + popupLines(ctx));
	ctx.close();
	await settle();
	await settle();
});

await check("мультивыбор в коротком окне: «Отправить» всегда видно, список крутится", async () => {
	const rows = 12;
	const ctx = makePopupCtx(rows);
	void pi.tool.execute("p2", { ...MANY, multiSelect: true }, undefined, undefined, ctx);
	await settle();
	for (const input of [KEYS.down, KEYS.pageDown, KEYS.home, KEYS.end]) {
		const text = popupLines(ctx);
		if (ctx.popup.render(60).length > rows) throw new Error("попап выше терминала: " + ctx.popup.render(60).length);
		if (!/Отправить/.test(text)) throw new Error("пункта «Отправить» нет: " + text);
		ctx.popup.handleInput(input);
	}
	if (!/> .*Отправить/.test(popupLines(ctx))) throw new Error("End не навёл на «Отправить»: " + popupLines(ctx));
	ctx.close();
});

// --- Баг 1: abort хода обязан ЗАКРЫТЬ открытый попап (done вызван), а не оставить осиротевший ---
await check("abort посреди открытого попапа закрывает компонент (done вызван)", async () => {
	const ac = new AbortController();
	const rows = 12;
	let doneArg = "NOT_CALLED";
	let doneCalled = false;
	let popupValue = "PENDING";
	const ctx = makeCtx();
	// проксируем фабрику: запоминаем переданный pi `done` (4-й аргумент) и оборачиваем его
	ctx.ui.custom = (factory) =>
		new Promise((resolve) => {
			const done = (r) => {
				doneCalled = true;
				doneArg = r;
				popupValue = r;
				resolve(r);
			};
			ctx.popup = factory({ terminal: { rows, columns: 60 }, requestRender() {} }, theme, null, done);
		});

	const pending = pi.tool.execute("b1", Q, ac.signal, undefined, ctx);
	await settle();
	if (!ctx.popup) throw new Error("попап не открылся");
	ac.abort();
	const r = await Promise.race([
		pending,
		new Promise((_, rej) => setTimeout(() => rej(new Error("висит: execute не завершился после abort")), 2000)),
	]);
	if (!doneCalled) throw new Error("done не вызван: осиротевший попап остался на экране");
	if (doneArg !== undefined) throw new Error("попап закрыт не с undefined: " + JSON.stringify(doneArg));
	// попап-промис резолвится undefined
	if (popupValue !== undefined) throw new Error("попап не резолвнулся undefined: " + JSON.stringify(popupValue));
	if (!JSON.stringify(details(r)).includes("cancelled")) throw new Error("не cancelled: " + JSON.stringify(r?.details));
});

// --- Баг 2: RPC-режим — ctx.ui.custom возвращает undefined вместо промиса → unavailable, не cancelled ---
await check("RPC: ui.custom вернул не-промис (undefined) → unavailable, не cancelled", async () => {
	const ctx = makeCtx({ ui: true });
	ctx.ui.custom = () => undefined; // как в RPC: custom() возвращает undefined, фабрика не вызывается
	const r = await pi.tool.execute("b2", Q, undefined, undefined, ctx);
	const d = JSON.stringify(r?.details);
	if (!d.includes("unavailable")) throw new Error("не unavailable: " + d);
	if (d.includes("cancelled")) throw new Error("отчёт отмене вместо недоступности: " + d);
});

await check("RPC: ui.custom вернул Promise<undefined> (обёртка withUIPrompt) → unavailable", async () => {
	const ctx = makeCtx({ ui: true });
	// реальная обёртка pi: run().finally(finish) → промис, фабрика не дёргается, резолв undefined
	ctx.ui.custom = () => Promise.resolve(undefined);
	const r = await pi.tool.execute("b3", Q, undefined, undefined, ctx);
	const d = JSON.stringify(r?.details);
	if (!d.includes("unavailable")) throw new Error("не unavailable: " + d);
});

// prepareArguments: квантованная модель шлёт options строкой/фрагментами — чиним до валидации
await check("prepareArguments: options-JSON-строка починен в массив", () => {
	const out = pi.tool.prepareArguments({ question: "Q", options: '[{"label":"A"},{"description":"о","label":"B"}]' });
	if (!Array.isArray(out.options) || out.options.length !== 2) throw new Error("options: " + JSON.stringify(out.options));
	if (out.options[0].label !== "A" || out.options[1].label !== "B" || out.options[1].description !== "о") throw new Error("элементы: " + JSON.stringify(out.options));
	if (out.question !== "Q") throw new Error("question потерян");
});
await check("prepareArguments: фрагменты «label: X» починены в объекты", () => {
	const out = pi.tool.prepareArguments({ question: "Q", options: ["label: Нет, оставить по спеку (рекомендуется)", "label: Да, датировать"] });
	if (out.options.some((o) => typeof o !== "object" || !o.label)) throw new Error("фрагменты: " + JSON.stringify(out.options));
	if (out.options[0].label !== "Нет, оставить по спеку (рекомендуется)") throw new Error("label: " + out.options[0].label);
});
await check("prepareArguments: элемент — JSON-объект в строке", () => {
	const out = pi.tool.prepareArguments({ question: "Q", options: ['{"label": "A"}', "B вариант"] });
	if (out.options[0].label !== "A" || out.options[1].label !== "B вариант") throw new Error(JSON.stringify(out.options));
});
await check("prepareArguments: валидный вход не тронут", () => {
	const inp = { question: "Q", options: [{ label: "A" }, { label: "B", description: "d" }] };
	const out = pi.tool.prepareArguments(inp);
	if (JSON.stringify(out.options) !== JSON.stringify(inp.options)) throw new Error(JSON.stringify(out.options));
});
await check("prepareArguments: мусор-строка не выдумывается, без options не падает", () => {
	const bad = pi.tool.prepareArguments({ question: "Q", options: "не json и не массив" });
	if (bad.options !== "не json и не массив") throw new Error("честный провал expected: " + JSON.stringify(bad.options));
	const no = pi.tool.prepareArguments({ question: "Q" });
	if (!no || no.question !== "Q") throw new Error("без options сломался");
	pi.tool.prepareArguments(undefined);
});

console.log(results.join("\n"));
if (results.some((r) => r.startsWith("FAIL"))) process.exit(1);
