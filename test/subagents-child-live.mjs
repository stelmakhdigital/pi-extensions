/**
 * Живая проверка фикса 6145554 (НЕ часть npm test: файл не заканчивается на .test.mjs).
 *
 * Инцидент: ребёнок, запущенный через `bash <name>-<id>.launch.sh`, при job control даёт
 * pane_current_command=bash, а живой pi — его потомок. Уборщик сирот принимал такую панель
 * за осиротевшую оболочку и убивал на первом свипе после grace.
 *
 * Здесь прогоняется НАСТОЯЩИЙ путь спавна (spawnAgentInternal → createSurface →
 * waitForShellReady → sendCommand → writePaneRecord → running → livePanes) против
 * настоящего tmux, и настоящий свип (watch-тики + session_start) обязан пощадить живого
 * ребёнка с cmd=bash. Контрольная панель той же формы (bash + живой потомок), но НЕ в
 * running, обязана быть закрыта в том же свипе — иначе прогон ничего не доказывает.
 *
 * Фаза 2 добирает обещание из комментария фикса («мёртвых опекаемых ловит crash-путь/
 * sentinel в watchTick, уборщик им не нужен»): живой потомок убивается, `.exit`-сайдкар
 * НЕ записан, в панели остаётся только `echo __SUBAGENT_EXIT_$?`. Родитель обязан поймать
 * это sentinel-сканом, уведомить и доставить итог в сессию. Дальше — зафиксированный
 * контракт: при дефолтном cleanup.keepOnError finishSubagent панель СОХРАНЯЕТ и след не
 * снимает, а без живых детей таймер стоит (stopWatch), так что в простое панель живёт и
 * забирает её ближайший свип. «Посмотри, что упало» надо успеть до следующего спавна.
 *
 * Фейковый «pi» — shell-функция из BASH_ENV (её наследует bash в новой панели), которая
 * живёт как потомок bash: дешёвый живой child вместо настоящих токенов модели.
 * Приватный tmux-сервер (-L), чужие сессии не видны и не трогаются.
 * Запуск: node test/subagents-child-live.mjs   (нужен tmux; ~3 минуты, grace настоящий)
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

delete process.env.PI_SUBAGENTS_CHILD_ID;
delete process.env.PI_SUBAGENTS_SPAWNING;
delete process.env.PI_YOLO;
process.env.PI_SUBAGENTS_HANDOFF = "never";
// Новая панель поднимает zsh+cwd-скрипт: 700 мс дефолт sometimes не дожидается промпта.
process.env.PI_SUBAGENTS_SHELL_READY_MS = "5000";

const REPO = fileURLToPath(new URL("../", import.meta.url)).replace(/\/+$/, "");
const jiti = createJiti(import.meta.url);
const ext = jiti(join(REPO, "extensions/subagents/index.ts"));

const SOCK = "pi-sub-child-e2e";
const SESSION = "parent";
try { execFileSync("tmux", ["-V"], { encoding: "utf8" }); }
catch { console.log("skip: tmux не установлен"); process.exit(0); }

const T = (...a) => {
	try { return execFileSync("tmux", ["-L", SOCK, ...a], { encoding: "utf8" }).trim(); }
	catch (e) { return `ERR ${String(e.message).split("\n")[0]}`; }
};
const kids = (pid) => {
	try { return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n").filter(Boolean); }
	catch { return []; }
};
const comm = (pid) => {
	try { return execFileSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" }).trim(); } catch { return ""; }
};
const descendants = (pid) => kids(pid).flatMap((c) => kids(c).length ? [c, ...descendants(c)] : [c]);
const pidWithComm = (pid, name) => descendants(pid).find((p) => comm(p) === name);
/** Живой процесс нужного имени где-то в дереве панели (ребёнок bash, а не сам bash). */
const liveUnder = (panePid, name) => pidWithComm(panePid, name) !== undefined;

let fail = 0;
const log = (...a) => console.log(...a);
const ck = (c, m) => { log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const paneCmd = (p) => T("display-message", "-p", "-t", p, "#{pane_current_command}");
const panePidOf = (p) => Number(T("display-message", "-p", "-t", p, "#{pane_pid}"));
const alivePanes = () => new Set(T("list-panes", "-s", "-F", "#{pane_id}").split("\n").filter(Boolean));
const paneAlive = (p) => alivePanes().has(p);

const fix = mkdtempSync(join(tmpdir(), "e2e-child-fix-"));
const root = mkdtempSync(join(tmpdir(), "e2e-child-root-"));
const SID = "sessE2E";
const dir = join(root, "artifacts", SID);
mkdirSync(dir, { recursive: true });

// «pi» как функция: bash в панели берёт её из BASH_ENV, живой потомок остаётся внутри bash.
const envFile = join(fix, "bashenv.sh");
writeFileSync(envFile, 'pi() { sleep 300; }\n', "utf8");
// Скрипт той же формы, что пишет buildLaunchScript (pi с аргументами), — для контрольной панели.
const ctlScript = join(fix, "ctl.launch.sh");
writeFileSync(ctlScript, "#!/bin/bash\npi --session ctl\n", "utf8");

// Все обращения к расширению мимо реестра хендлеров (pi.sendMessage — доставка результата
// в родительскую сессию) пишутся в sent: на них и проверяем, что sentinel-путь доставил итог.
const sent = [];
const pi = new Proxy(
	{ handlers: {}, on: (e, f) => { pi.handlers[e] = f; }, getFlag: () => false },
	{ get: (t, k) => (k in t ? t[k] : (a, b) => { sent.push({ m: String(k), a, b }); }) },
);
const notes = [];
const mkCtx = () => ({
	cwd: REPO, isProjectTrusted: () => true, hasUI: false, mode: "print",
	sessionManager: {
		getSessionDir: () => root, getSessionId: () => SID,
		getSessionFile: () => join(root, "parent.jsonl"), getBranch: () => [],
	},
	ui: { notify: (t) => notes.push(t), setStatus() {}, setWidget() {}, select: async () => undefined, theme: { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s } },
});
const trailFiles = () => readdirSync(dir).filter((f) => f.endsWith(".pane"));
const trailOf = (pane) => trailFiles().find((f) => readFileSync(join(dir, f), "utf8").split("\n")[0] === pane);

async function main() {
	T("kill-server");
	const base = T("new-session", "-d", "-s", SESSION, "-x", "220", "-y", "55", "-P", "-F", "#{pane_id}");
	if (!base.startsWith("%")) throw new Error("не поднялась приватная сессия: " + base);
	T("set-environment", "-g", "BASH_ENV", envFile);
	const sock = T("display-message", "-p", "-t", base, "#{socket_path}");
	const serverPid = T("display-message", "-p", "-t", base, "#{pid}");
	// Дальше расширение зовёт tmux БЕЗ -L: сокет берётся из TMUX (как у настоящей pi внутри tmux).
	process.env.TMUX = `${sock},${serverPid},0`;
	process.env.TMUX_PANE = base;
	log(`приватный сервер ${SOCK}: сокет ${sock}, панель родителя ${base}`);

	ext.default(pi);
	await pi.handlers.session_start({}, mkCtx());

	// ── реальный путь спавна ──
	const res = await ext.spawnAgentInternal({ task: "repro: живи долго", name: "repro" }, pi);
	ck(res.ok === true, `spawnAgentInternal: ${res.ok ? `ребёнок ${res.id} в панели ${res.surface}` : res.error}`);
	if (!res.ok) return;
	const child = res.surface;

	// Контроль: та же форма панели (bash + живой потомок), но НЕ под опекой running.
	// split-window, не new-window: на сервере без прикреплённого клиента tmux 3.7
	// отвечает `new-window -P` ошибкой «no current client» (exit 1), панель при этом создав.
	const ctl = T("split-window", "-d", "-h", "-t", base, "-P", "-F", "#{pane_id}", `bash ${ctlScript}`);
	if (!ctl.startsWith("%")) throw new Error("не поднялась контрольная панель: " + ctl);
	writeFileSync(join(dir, "ctl-abc123.pane"), ctl + "\n");
	log(`контрольная панель ${ctl}, след ctl-abc123.pane`);

	// ждём, пока в обеих панелях поднимется bash со живым потомком
	let childCmd = "", ctlCmd = "";
	for (let i = 0; i < 20; i++) {
		childCmd = paneCmd(child); ctlCmd = paneCmd(ctl);
		if (childCmd === "bash" && ctlCmd === "bash" && liveUnder(panePidOf(child), "sleep") && liveUnder(panePidOf(ctl), "sleep")) break;
		await sleep(500);
	}
	ck(childCmd === "bash", `инцидент воспроизведён: у панели живого ребёнка pane_current_command=${childCmd}`);
	ck(liveUnder(panePidOf(child), "sleep"), "внутри bash жив потомок (он и есть «живой pi» инцидента)");
	ck(ctlCmd === "bash" && liveUnder(panePidOf(ctl), "sleep"), `контрольная панель такой же формы: cmd=${ctlCmd}, потомок жив`);
	ck(trailOf(child) !== undefined, `след ребёнка записан спавном: ${trailOf(child)}`);
	// свип не должен достать до child через livePanes; контроль закрывается — значит свип работал
	const childTrail = trailOf(child);

	log(`grace ${ext.ORPHAN_GRACE_MS / 1000} с — ждём по-настоящему, watch-тики свипят сами...`);
	await sleep(ext.ORPHAN_GRACE_MS + 25_000);
	// принудительный свип тем же ctx — чтобы «не повезло с тиком» не сошло за проходит
	await pi.handlers.session_start({}, mkCtx());
	await sleep(800);

	ck(paneAlive(child), `панель живого ребёнка (${child}) пережила свипы после grace`);
	ck(childTrail && existsSync(join(dir, childTrail)), `след ребёнка цел: ${childTrail}`);
	ck(paneCmd(child) === "bash", `в момент проверки cmd панели ребёнка снова ${paneCmd(child)} (уборщик видел бы «оболочку»)`);
	ck(!paneAlive(ctl), `контрольная панель ${ctl} без опеки закрыта — свип в этом прогоне работал`);
	ck(!existsSync(join(dir, "ctl-abc123.pane")), "её след снят");
	ck(notes.some((n) => n.includes("закрыл панель") && n.includes(ctl)), `уведомление о закрытии контроля: ${notes.find((n) => n.includes(ctl)) ?? "нет ни одного"}`);

	// ── фаза 2: ребёнок умер без сайдкара — sentinel в панели, опёка снята, панель не течёт ──
	const deadPid = pidWithComm(panePidOf(child), "sleep");
	const notesBefore = notes.length;
	ck(!!deadPid, `дочерний «pi» найден и убит (pid ${deadPid}) — .exit-сайдкар не записан`);
	if (deadPid) process.kill(Number(deadPid));
	await sleep(1500);
	const tail = T("capture-pane", "-p", "-t", child, "-S", "-30");
	ck(/__SUBAGENT_EXIT_\d+/.test(tail), "в панели видно sentinel выхода: " + (tail.match(/__SUBAGENT_EXIT_\d+/)?.[0] ?? ""));
	const expectedShell = T("display-message", "-p", "#{default-shell}").split("/").pop() || "bash";
	ck(paneCmd(child) === expectedShell, `панель вернулась в shell (cmd=${paneCmd(child)}, expected=${expectedShell}) — пока опёка не снята, уборщик обязан её щадить`);

	// Родитель обязан сам заметить смерть sentinel-сканом (раз в 5 тиков) и снять опёку.
	let finishedNote = false, steered = false;
	for (let i = 0; i < 30; i++) {
		finishedNote = notes.slice(notesBefore).some((n) => n.includes("failed") || n.includes("finished"));
		steered = sent.some((c) => c.m === "sendMessage" && c.b?.deliverAs === "steer");
		if (finishedNote && steered) break;
		await sleep(2000);
	}
	ck(finishedNote, `родитель сам понял о смерти: ${notes.slice(notesBefore).filter((n) => /failed|finished/.test(n)).join(" | ")}`);
	ck(steered, "итог доставлен в родительскую сессию (pi.sendMessage, deliverAs: steer)");

	// Контракт (решение 2026-12-21): уборщик главнее keepOnError. finishSubagent при
	// keepOnError (дефолт cleanup.keepOnError=true) панель НЕ закрывает и след НЕ снимает,
	// а периодического подбора больше нет: без живых детей watchTick останавливает таймер
	// (stopWatch). Значит в простое панель живёт, а заберёт её ближайший свип — здесь
	// принудительный session_start тем же ctx (в живой сессии это следующий спавн).
	// Именно поэтому «посмотри, что упало» надо успеть до следующего спавна.
	ck(paneAlive(child), `панель сохранена (keepOnError) и подбора в простое нет: ${child} жива`);
	ck(existsSync(join(dir, childTrail)), `след до свипа цел: ${childTrail}`);
	await pi.handlers.session_start({}, mkCtx());
	let swept = false, trailGone = false;
	for (let i = 0; i < 10; i++) {
		swept = !paneAlive(child);
		trailGone = !existsSync(join(dir, childTrail));
		if (swept && trailGone) break;
		await sleep(1000);
	}
	ck(swept, `ближайший свип забрал панель умершего ребёнка (${child}) — иначе она текла бы вечно`);
	ck(trailGone, `след снят: ${childTrail}`);
	// notify идёт из .then() после capture-pane — давай доставке долететь
	await sleep(700);
	ck(notes.some((n) => new RegExp(`\u0437\u0430\u043a\u0440\u044b\u043b \u043f\u0430\u043d\u0435\u043b\u044c ${child}[ (]`).test(n)), `уведомление о закрытии ребёнка: ${notes.filter((n) => n.includes("\u0437\u0430\u043a\u0440\u044b\u043b \u043f\u0430\u043d\u0435\u043b\u044c")).join(" | ")}`);
	log(fail ? `FAIL-ов: ${fail}` : "всё зелёное");
}

main()
	.catch((e) => { fail++; log("EXC", e && e.stack ? e.stack : String(e)); })
	.finally(async () => {
		T("kill-server");
		for (const d of [fix, root]) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
		// watch-таймер расширения держит event loop — выходим явно
		process.exit(fail ? 1 : 0);
	});
