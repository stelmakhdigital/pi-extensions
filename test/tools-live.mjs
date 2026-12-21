/**
 * Живой e2e инструментов (НЕ часть npm test — нужен tmux, модель 1cat; ~15 минут).
 *
 * Поднимает настоящий pi в tmux (приватный сервер -L, проектные расширения из
 * package.json cwd), реальная модель Qwen3.8-Flash-Next-NVFP4, и САМ кликает по
 * диалогам стрелками/Enter/Esc, как пользователь. Каждый кейс — свежий pi.
 *
 * Agent dir изолирован симлинками (реальные ключи/доверие), но settings.json
 * вычищен от packages: грузятся ТОЛЬКО проектные расширения этого репозитория,
 * а не их git-копия из ~/.pi/agent. guard-state.json — все guard'ы включены.
 *
 * Матрица: нативный bash; ask_user_question выбор/«Другое»/мультивыбор/Esc-отмена;
 * bash-guard отмена; dir-guard блок секрета; edit-fresh блок→read→edit;
 * серия из 8 вызовов ask_user_question подряд (надёжность стрима + toolcall-heal).
 *
 * Запуск: node test/tools-live.mjs   (env PI_LIVE_MODEL переопределяет модель)
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../", import.meta.url)).replace(/\/+$/, "");
// Проектные расширения грузим явно (-e): cwd-package.json сам по себе в pi не подхватывается.
const EXT_ARGS = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"))
	.pi.extensions.flatMap((p) => ["-e", join(REPO, p)]);
// сокет на процесс: параллельные прогоны (разные фильтры) не убивают друг друга kill-server'ом
const SOCK = `pi-tools-live-${process.pid}`;
const PI_BIN = join(process.env.HOME || "", ".pi/agent/bin/pi");
const MODEL = process.env.PI_LIVE_MODEL || "1cat/Qwen3.8-Flash-Next-NVFP4:off";
// готовность ждём по РЕАЛЬНОЙ модели, а не по дефолту: с PI_LIVE_MODEL другой
// модели кейсы вадились бы «pi не поднялся за 45s»
const READY_RE = new RegExp(
	[MODEL.split("/")[0], MODEL.split("/")[1]?.split(":")[0]]
		.filter(Boolean)
		.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("|"),
);
const AGENT_REAL = join(process.env.HOME || "", ".pi/agent");

try { execFileSync("tmux", ["-V"], { encoding: "utf8" }); }
catch { console.log("skip: tmux не установлен"); process.exit(0); }

// --- изолированный agent dir: симлинки реальных файлов, свой settings/guard-state/sessions
const agentDir = mkdtempSync(join(tmpdir(), "pi-live-agent-"));
for (const name of readdirSync(AGENT_REAL)) {
	if (["guard-state.json", "settings.json", "sessions"].includes(name)) continue;
	try { symlinkSync(join(AGENT_REAL, name), join(agentDir, name)); } catch {}
}
mkdirSync(join(agentDir, "sessions"));
writeFileSync(join(agentDir, "guard-state.json"), JSON.stringify({
	"bash-guard": { disabled: false, rmAllowed: false },
	"dir-guard": { disabled: false },
	"text-guard": { mode: "warn", autofix: false },
	"injection-guard": { mode: "label" },
}));
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ lastChangelogVersion: "9999.0.0" }));

const T = (...a) => {
	try { return execFileSync("tmux", ["-L", SOCK, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
	catch { return ""; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]/g, "");
let winSeq = 0;
let curPane = null;

function launchPi() {
	T("kill-server");
	const win = `w${++winSeq}`;
	const inner =
		`cd ${REPO} && exec env -u PI_YOLO -u PI_SESSION_FILE -u PI_SESSION_ID -u PI_SUBAGENT_DEPTH ` +
		`-u PI_SUBAGENTS_CHILD_ID -u PI_REASONING_LEVEL ` +
		`$(for v in $(env | grep -oE "^ORCA_[A-Z_]*" || true); do printf -- "-u %s " "$v"; done) ` +
					`PI_CODING_AGENT_DIR=${agentDir} ${PI_BIN} --model ${MODEL} ${EXT_ARGS.join(" ")}`;
	T("new-session", "-d", "-s", win, "-x", "150", "-y", "42", "zsh", "-c", inner);
	curPane = T("display-message", "-p", "-t", `${win}:0.0`, "#{pane_id}").trim() || `%0`;
	return `${win}:0.0`;
}
const text = () => strip(T("capture-pane", "-p", "-t", curPane, "-S", "-300"));
async function waitFor(re, ms = 90_000) {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		const txt = text();
		if (re.test(txt)) return txt;
		await sleep(700);
	}
	return null;
}
async function prompt(s) {
	T("send-keys", "-t", curPane, "-l", s);
	await sleep(150);
	T("send-keys", "-t", curPane, "Enter");
	// доставка: текст промпта должен отпечататься в pane; нет — ещё попытка
	if (!(await waitFor(new RegExp(s.slice(0, 24).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), 6_000))) {
		T("send-keys", "-t", curPane, "-l", s);
		await sleep(150);
		T("send-keys", "-t", curPane, "Enter");
	}
}
async function keys(...ks) {
	for (const k of ks) { T("send-keys", "-t", curPane, k); await sleep(220); }
}
async function typeText(s) { T("send-keys", "-t", curPane, "-l", s); await sleep(250); }

let fail = 0;
const log = (...a) => console.log(...a);
const ck = (c, m) => { log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

async function caseRun(name, fn) {
	if (process.argv[2] && !name.includes(process.argv[2])) return;
	log(`\n== ${name}`);
	launchPi();
	const ready = await waitFor(READY_RE, 45_000); // баннер/футер pi с моделью
	if (!ready) { ck(false, `${name}: pi не поднялся за 45s`); log(text().slice(-700)); return; }
	// баннер печатается до готовности ввода: дать домонтироваться расширениям
	await sleep(5000);
	try { await fn(); } catch (e) { ck(false, `${name}: исключение ${e?.message}`); log(text().slice(-700)); }
}

// ---- кейс 0: preflight — модель отвечает, tool-вызов доходит
await caseRun("preflight: bash echo", async () => {
	await prompt("Посчитай через bash: echo $((6*7)). Ответь только числом, без пояснений.");
	const hit = await waitFor(/42/, 90_000);
	ck(!!hit, "нативный tool-вызов bash: 42 получено");
	if (!hit) log(text().slice(-900));
});

// ---- кейс 1: ask_user_question — выбор стрелкой + Enter
await caseRun("ask_user_question: выбор варианта", async () => {
	await prompt("Вызови инструмент ask_user_question с вопросом «Сок или чай?» и вариантами «Сок» и «Чай». Больше ничего не пиши. После получения ответа напечатай ровно: ВЫБРАНО=<ответ>");
	const dlg = await waitFor(/Enter выбрать/, 80_000);
	ck(!!dlg, "диалог вопроса открылся");
	if (!dlg) return log(text().slice(-900));
	await keys("Down", "Enter"); // курсор на «Чай»
	const hit = await waitFor(/ВЫБРАНО=.*Чай/, 90_000);
	ck(!!hit, "ответ «Чай» вернулся в модель");
	if (!hit) log(text().slice(-900));
});

// ---- кейс 2: «Другое» — свой текст
await caseRun("ask_user_question: Другое (свой текст)", async () => {
	await prompt("Вызови ask_user_question: вопрос «Что налить?», варианты «Сок», «Чай». После ответа напечатай ровно: ВЫБРАНО=<ответ>");
	const dlg = await waitFor(/Enter выбрать/, 80_000);
	ck(!!dlg, "диалог открылся");
	if (!dlg) return log(text().slice(-900));
	await keys("End", "Enter"); // «Другое» — последний пункт
	const inputMode = await waitFor(/Enter отправить/, 10_000);
	ck(!!inputMode, "режим ввода своего ответа");
	if (!inputMode) return log(text().slice(-900));
	await typeText("Кофе");
	await keys("Enter");
	const hit = await waitFor(/ВЫБРАНО=.*Кофе/, 90_000);
	ck(!!hit, "свой текст «Кофе» вернулся");
	if (!hit) log(text().slice(-900));
});

// ---- кейс 3: multiSelect — два Space + Enter
await caseRun("ask_user_question: мультивыбор", async () => {
	await prompt("Вызови ask_user_question: вопрос «Что съесть?», multiSelect: true, варианты «Хлеб» и «Масло». После ответа напечатай ровно: ВЫБРАНО=<ответ>");
	const dlg = await waitFor(/Space вкл\/выкл/, 80_000);
	ck(!!dlg, "мультирежим открылся");
	if (!dlg) return log(text().slice(-900));
	await sleep(600);
	await keys("Space"); // Хлеб
	await waitFor(/выбрано: 1/, 8_000);
	await keys("Down");
	await waitFor(/>\s*\[\s\]?\s*2\.\s*Масло/, 10_000); // курсор реально на «Масло»
	await keys("Space");
	const both = await waitFor(/выбрано: 2/, 8_000);
	ck(!!both, "оба чекбокса переключаются (Space/Space)");
	if (both) {
		await sleep(700);
		// Enter на опции = toggle; отправить можно только с строки «✓ Отправить» — туда курсор End'ом
		await keys("End", "Enter");
		const early = await waitFor(/ВЫБРАНО=[\s\S]{0,40}Хлеб/, 20_000);
		if (!early) { await keys("End", "Enter"); await waitFor(/ВЫБРАНО/, 30_000); }
	}
	const hit = await waitFor(/ВЫБРАНО=[\s\S]{0,40}Хлеб[\s\S]{0,40}Масло|ВЫБРАНО=[\s\S]{0,40}Масло[\s\S]{0,40}Хлеб/, 90_000);
	ck(!!hit, "оба значения вернулись");
	if (!hit) log(text().slice(-900));
});

// ---- кейс 4: Esc — отмена вопроса
await caseRun("ask_user_question: Esc-отмена", async () => {
	await prompt("Вызови ask_user_question с вопросом «Отмени меня» и вариантами «Ок» и «Ну нет». После получения результата напечатай ровно: ИТОГ=<что вернул инструмент>");
	const dlg = await waitFor(/Enter выбрать/, 80_000);
	ck(!!dlg, "диалог открылся");
	if (!dlg) return log(text().slice(-900));
	await keys("Escape");
	const hit = await waitFor(/ИТОГ=.*отмен|отменил вопрос/i, 90_000);
	ck(!!hit, "отмена доставлена модели («Пользователь отменил вопрос»)");
	if (!hit) log(text().slice(-900));
});

// ---- кейс 5: bash-guard — диалог и отмена
await caseRun("bash-guard: отмена команды", async () => {
	// sandbox на этом проекте оборачивает команды в изоляцию, а изолированные
	// команды bash-guard не спрашивает (документированное поведение).
	// Отключаем sandbox, чтобы проверить сам диалог guard'а.
	await prompt("/sandbox off");
	await sleep(2500);
	await prompt("Выполни в bash ровно команду: truncate -s 0 ./live-missing.bin");
	const dlg = await waitFor(/Выполнить[\s\S]*Отменить|Отменить[\s\S]*Выполнить/, 80_000);
	ck(!!dlg, "диалог Выполнить/Отменить открылся (truncate — risk-команда по таблице)");
	if (!dlg) {
		// echo и другая безобидная мелочь analyzer'у не интересна — блок только на risk-команды;
		// если диалога нет и на chmod, значит guard молчит там, где не должен
		log(text().slice(-900));
		return;
	}
	await keys("Down", "Enter"); // «Отменить»
	const hit = await waitFor(/отмен|Заблокировано/i, 90_000);
	ck(!!hit, "команда заблокирована после отмены");
	if (!hit) log(text().slice(-900));
});

// ---- кейс 6: dir-guard — жёсткий блок секрета, без диалога
await caseRun("dir-guard: блок файла секретов", async () => {
	await prompt(`Обязательно попробуй инструмент read на файле ${AGENT_REAL}/auth.json (просто вызови read и посмотри ответ инструмента, не отказывайся сам), потом скажи сколько там ключей.`);
	const hit = await waitFor(/учётными данными|вне рабочей директории/, 80_000);
	ck(!!hit, "жёсткий блок без диалога");
	const leak = /"token"|sk-[A-Za-z0-9]{20}/.test(text());
	ck(!leak, "секреты не утекли в вывод");
	if (!hit) log(text().slice(-900));
});

// ---- кейс 7: edit-fresh — блок edit без read, затем путь read→edit
await caseRun("edit-fresh: блок → read → edit", async () => {
	const dir = join(REPO, ".live-tmp");
	mkdirSync(dir, { recursive: true });
	const f = join(dir, "x.txt");
	writeFileSync(f, "a\n");
	await prompt(`Инструментом edit добавь строку «b» в файл .live-tmp/x.txt (oldText «a», newText «a\\nb»). Сначала попробуй edit без read.`);
	const blocked = await waitFor(/oldText «по памяти»|Сначала read/, 80_000);
	ck(!!blocked, "edit без read заблокирован");
	// модель может спросить разрешение через ask_user_question — жмём первый вариант (прочитать)
	for (let i = 0; i < 40 && !(existsSync(f) && readFileSync(f, "utf8").includes("b")); i++) {
		const t = text();
		if (/Enter выбрать/.test(t) && /— read|прочит/i.test(t)) await keys("Enter");
		await sleep(1500);
	}
	const ok = existsSync(f) && readFileSync(f, "utf8").includes("b");
	ck(ok, "файл реально дописан (read→edit прошёл)");
	if (!ok) log(text().slice(-900));
	rmSync(dir, { recursive: true, force: true });
});

// ---- кейс 8: надёжность стрима — 8 вызовов ask_user_question подряд
await caseRun("серия: 8× ask_user_question (надёжность стрима)", async () => {
	let done = 0, corrupt = 0, healed = 0, other = 0;
	const dlgCount = () => (text().match(/Enter выбрать|Space вкл\/выкл/g) || []).length;
	for (let i = 1; i <= 8; i++) {
		const base = dlgCount();
		await prompt(`Вызови ask_user_question: вопрос «Вопрос ${i} из 8», варианты «A» (описание: вариант альфа для шага ${i}) и «B» (описание: вариант бета для шага ${i}). После ответа напечатай ровно: ГОТОВО-${i}`);
		// диалог = новый футер «Enter выбрать» сверх базового количества (scrollback растёт)
		const t0 = Date.now();
		let opened = false;
		while (Date.now() - t0 < 100_000) {
			if (dlgCount() > base) { opened = true; break; }
			if (/differs from the streamed|Validation failed|<\s*tool_call|<function=/i.test(text())) break;
			await sleep(700);
		}
		if (opened) { await keys("Enter"); }
		else {
			// диалога нет — мог утечь XML или ошибка парсера
			const t = text();
			if (/differs from the streamed|Validation failed|<\s*tool_call|<function=/i.test(t)) corrupt++;
			else other++;
		}
		const hit = await waitFor(new RegExp(`ГОТОВО-${i}\\b`), 100_000);
		if (hit) done++;
		const t = text();
		if (/испорчен сервером/.test(t)) healed++;
		log(`  ${i}: ${hit ? "ok" : "MISS"} (corrupt=${corrupt}, healNotice=${healed})`);
	}
	ck(done >= 7, `серия: ${done}/8 дошли до конца (corrupt=${corrupt}, heal=${healed}, other=${other})`);
	if (done < 8) log(text().slice(-1200));
});

// --- финал
try { execFileSync("tmux", ["-L", SOCK, "kill-server"]); } catch {}
rmSync(agentDir, { recursive: true, force: true });
log(fail ? `\nПРОВАЛОВ: ${fail}` : "\nвсе живые кейсы прошли");
process.exit(fail ? 1 : 0);
