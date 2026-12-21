/**
 * Живая проверка уборщика сирот (НЕ часть npm test: файл не заканчивается на .test.mjs).
 * Поднимает СВОЮ tmux-сессию и прогоняет настоящий sweepOrphanPanes через session_start
 * расширения: квота закрытий, остаток в следующий свип, pane_dead, переиспользованный id,
 * «младший grace», изоляция каталогов двух родителей, наложение двух свипов (sweepInFlight)
 * и панель, в которую смотрит настоящий клиент (watched). Grace проходит по-настоящему,
 * поэтому прогон живёт ~2.5 минуты (tmux 3.7c).
 * Нужен прикреплённый клиент tmux: без него `new-window -P` отвечает «no current client»
 * и exit 1 (панель при этом создаётся) — id достать нечем. Прогон без клиента и на
 * приватном сервере (-L) — см. test/subagents-child-live.mjs, он использует split-window.
 * Запуск: node test/subagents-orphan-live.mjs   (нужен tmux; чужие сессии не трогаются)
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, utimesSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

delete process.env.PI_SUBAGENTS_CHILD_ID;
delete process.env.PI_YOLO;

const REPO = fileURLToPath(new URL("../", import.meta.url)).replace(/\/+$/, "");
const jiti = createJiti(fileURLToPath(import.meta.url));
const ext = jiti(join(REPO, "extensions/subagents/index.ts"));

const S = "pi-orphan-e2e";
try { execFileSync("tmux", ["-V"], { encoding: "utf8" }); } catch { console.log("skip: tmux не установлен"); process.exit(0); }
const T = (...a) => { try { return execFileSync("tmux", a, { encoding: "utf8" }).trim(); } catch (e) { return `ERR ${String(e.message).split("\n")[0]}`; } };
let fail = 0;
const ck = (c, m) => { log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const wins = () => { try { return T("list-windows", "-t", S, "-F", "#{window_index}").split("\n").length; } catch { return -1; } };
const cleanup = () => { T("kill-session", "-t", S); };
try { await main(); } finally { cleanup(); }
process.exit(fail ? 1 : 0);

async function main() {
	T("kill-session", "-t", S);
	// ── сцена: 1 сессия, свои панели ────────────────────────────────────────────
	const base = T("new-session", "-d", "-s", S, "-x", "900", "-y", "500", "-P", "-F", "#{pane_id}");
	if (!base.startsWith("%")) throw new Error("не поднялась тестовая сессия: " + base);
	const mk = (cmd) => T("new-window", "-d", "-t", S, "-P", "-F", "#{pane_id}", ...(cmd ? [cmd] : []));
	const orphans = [], alivePanes = [];
	for (let i = 0; i < 9; i++) orphans.push(mk());            // оболочки = сироты (pi вышел)
	for (let i = 0; i < 2; i++) alivePanes.push(mk("sleep 600")); // «живые дети»
	// мёртвая панель (remain-on-exit): pane_dead=1
	const deadPane = mk();
	const deadPaneWin = T("display-message", "-p", "-t", deadPane, "#{window_id}");
	T("setw", "-t", deadPaneWin, "remain-on-exit", "on");
	await sleep(300);
	T("respawn-pane", "-k", "-t", deadPane, "false"); // команда выдохнет => pane_dead=1, панель остаётся
	await sleep(500);
	// «чужая»: след написан ДО создания сессии => якорь возраста свежее метки
	await sleep(1200);
	const foreign = mk();
	log(`сессия ${S}: базовая ${base}, сирот ${orphans.length}, живых ${alivePanes.length}, мёртвая ${deadPane}, чужая ${foreign}`);

	// ── следы: два родителя (A и B) + отдельный каталог C для проверки наложения ──
	const rootOf = (id) => { const r = mkdtempSync(join(tmpdir(), `e2e-${id}-`)); mkdirSync(join(r, "artifacts", id), { recursive: true }); return r; };
	const rootA = rootOf("sessA"), rootB = rootOf("sessB"), rootC = rootOf("sessC");
	const dirOf = (r, id) => join(r, "artifacts", id);
	const trail = (dir, name, pane, mtimeMs) => { const p = join(dir, name); writeFileSync(p, pane + "\n"); const t = new Date(mtimeMs); utimesSync(p, t, t); return p; };
	const W = Date.now();                 // момент создания сессии (~now)
	const dA = dirOf(rootA, "sessA"), dB = dirOf(rootB, "sessB"), dC = dirOf(rootC, "sessC");
	// A: 6 сирот (квота 5!), 2 живых, мёртвая, чужая свежая, пропавшая, битый, младший grace
	for (let i = 0; i < 6; i++) trail(dA, `job-a${i}.pane`, orphans[i], W);
	for (let i = 0; i < 2; i++) trail(dA, `alive-a${i}.pane`, alivePanes[i], W);
	trail(dA, "dead-a.pane", deadPane, W);
	trail(dA, "foreign-a.pane", foreign, W - 60_000);   // след старше сессии => id переиспользован
	trail(dA, "gone-a.pane", "%99999", W);
	trail(dA, "broken-a.pane", "не-pane", W);
	// B: 2 своих сироты (это панели orphans[7], orphans[8])
	for (let i = 0; i < 2; i++) trail(dB, `job-b${i}.pane`, orphans[7 + i], W);
	// C: 6 сирот — тот же каталог, два свипа одновременно (проверка sweepInFlight)
	for (let i = 0; i < 6; i++) trail(dC, `job-c${i}.pane`, orphans[i], W);

	// ── ExtensionAPI: фиксируем notify, включаем родительский режим ──
	const pi = new Proxy({ handlers: {}, on: (e, f) => { pi.handlers[e] = f; }, getFlag: () => false }, { get: (t, k) => (k in t ? t[k] : () => {}) });
	const notes = [];
	const mkCtx = (root, id) => ({
		cwd: REPO, isProjectTrusted: () => true, hasUI: false, mode: "print",
		sessionManager: { getSessionDir: () => root, getSessionId: () => id },
		ui: { notify: (t) => notes.push(t), setStatus(){}, setWidget(){}, select: async () => undefined, theme: { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s } },
	});
	ext.default(pi);
	process.env.TMUX_PANE = base;
	const panes = () => new Set(T("list-panes", "-s", "-t", S, "-F", "#{pane_id}").split("\n").filter(Boolean));
	const alive = (p) => panes().has(p);
	const start = (root, id) => pi.handlers.session_start({}, mkCtx(root, id));

	// ── 0. снимок панелей с реального сервера ──
	const backend = jiti(join(REPO, "extensions/subagents/tmux-backend.ts"));
	const snap = await backend.createTmuxBackend().listPanes();
	ck(snap.size >= 12, `listPanes на реальном сервере: ${snap.size} панелей, createdSec у всех > 0: ${[...snap.values()].every((p) => p.createdSec > 0)}`);
	ck([...snap.values()].every((p) => typeof p.watched === "boolean" && typeof p.cmd === "string"), "разбор watched/cmd без сюрпризов");
	ck(snap.get(base)?.watched === false, "detached-сессия: ни одна панель не «под взглядом»");

	log(`grace ${ext.ORPHAN_GRACE_MS / 1000} с — ждём по-настоящему...`);
	await sleep(ext.ORPHAN_GRACE_MS + 15_000);
	trail(dA, "fresh-a.pane", orphans[6], Date.now()); // тольтко что написан — младше grace

	// ── 1. родитель A: квота, живые, мёртвая, чужая, битый, grace ──
	notes.length = 0;
	await start(rootA, "sessA");
	await sleep(400);
	const survivors = orphans.slice(0, 6).filter(alive);
	ck(notes.length === ext.SWEEP_MAX_CLOSES, `квота: закрыто ${notes.length} из 7 кандидатов A (= ${ext.SWEEP_MAX_CLOSES})`);
	ck(survivors.length === 7 - ext.SWEEP_MAX_CLOSES, `вне квоты остались ${survivors.length} панели A`);
	ck(orphans.slice(7).every(alive), "панели родителя B свип A не тронул");
	ck(alivePanes.every(alive), "панели «живых детей» (sleep) не тронуты");
	ck(!alive(deadPane), "pane_dead=1 закрыта");
	ck(alive(foreign), "панель под переиспользованным id (след старше сессии) НЕ закрыта");
	ck(!existsSync(join(dA, "foreign-a.pane")), "её след снят как вечный чужой");
	ck(!existsSync(join(dA, "gone-a.pane")), "след пропавшей панели снят");
	ck(existsSync(join(dA, "broken-a.pane")), "битый след не тронут");
	ck(existsSync(join(dA, "fresh-a.pane")) && alive(orphans[6]), "след младше grace — панель жива, след цел");
	ck(readdirSync(dA).filter((f) => f.endsWith(".pane")).length === 6, `следов A осталось: ${readdirSync(dA).filter((f)=>f.endsWith(".pane")).length} (остаток квоты 2 + живые 2 + младший 1 + битый 1)`);
	ck(readdirSync(dB).length === 2 && orphans.slice(7).every(alive), "каталог родителя B и его панели не тронуты свипом A");
	ck(notes.length === ext.SWEEP_MAX_CLOSES, `уведомлений ровно по числу закрытий: ${notes.length}`);
	ck(notes.every((n) => /pi вышел \d+ мин назад/.test(n)), `формулировка с возрастом: ${notes[0]?.slice(0, 120)}`);

	log(`[окна] после A#1: ${wins()}`);
	// ── 2. остаток добирается следующим свипом ──
	notes.length = 0;
	await start(rootA, "sessA");
	await sleep(400);
	ck(orphans.slice(0, 6).every((p) => !alive(p)), `остаток A закрыт вторым свипом (живых: ${orphans.slice(0,6).filter(alive).length})`); // остаток квоты — в следующий свип
	ck(alive(orphans[6]), "младший grace по-прежнему жив");

	log(`[окна] после A#2: ${wins()}`);
	// ── 3. родитель B закрывает своих ──
	notes.length = 0;
	await start(rootB, "sessB");
	await sleep(400);
	ck(orphans.slice(7).every((p) => !alive(p)), "оба сироты B закрыты свипом B");
	ck(alive(orphans[6]) && existsSync(join(dA, "fresh-a.pane")), "чужие следы в каталоге B не появились, панель A цела");

	log(`[окна] после B: ${wins()}`);
	// ── 4. наложение: два свипа одного родителя одновременно ──
	void rootC;
	const freshOrphans = [];
	for (let i = 0; i < 7; i++) freshOrphans.push(mk());
	await sleep(1500);
	const rootC2 = rootOf("sessC2");
	const dC2 = dirOf(rootC2, "sessC2");
	// mtime позже создания сессии (якорь возраста) и старше grace относительно now
	for (let i = 0; i < 7; i++) trail(dC2, `job-d${i}.pane`, freshOrphans[i], W + 5_000);
	notes.length = 0;
	await Promise.all([start(rootC2, "sessC2"), start(rootC2, "sessC2")]);
	await sleep(600);
	const closedBoth = freshOrphans.filter((p) => !alive(p));
	ck(closedBoth.length === ext.SWEEP_MAX_CLOSES, `одновременные свипы: закрыто ${closedBoth.length} (= квоте), не ${freshOrphans.length} — sweepInFlight работает`);
	ck(readdirSync(dC2).filter((f) => f.endsWith(".pane")).length === 7 - ext.SWEEP_MAX_CLOSES, "следы незакрытых остались на следующий свип");

	log(`[окна] после наложения: ${wins()}`);
	// ── 5. панель под взглядом реального клиента ──
	const leftovers = freshOrphans.filter((p) => alive(p));
	ck(leftovers.length === 7 - ext.SWEEP_MAX_CLOSES, `после наложения живых осталось: ${leftovers.length}`);
	const watchedPane = mk();
	await sleep(1500);
	trail(dC2, "watch.pane", watchedPane, W + 5_000);
	// клиент tmux по-настоящему: pty через script, отделённый процесс
	const client = spawn("script", ["-q", "/dev/null", "tmux", "attach", "-t", S], { detached: true, stdio: "ignore" });
	client.unref();
	await sleep(2500);
	// наводим клиента НА панель уже после attach: attach показывает текущее
	// окно сессии, поэтому select-команды до него теряются
	T("select-window", "-t", watchedPane);
	T("select-pane", "-t", watchedPane);
	await sleep(700);
	const winIdx = T("display-message", "-p", "-t", watchedPane, "#{window_index}");
	const att = T("list-sessions").split("\n").find((l) => l.startsWith(S + ":"));
	log("сессия с клиентом:", att, "| панель под взглядом:", watchedPane, "в окне", winIdx);
	const snapW = await backend.createTmuxBackend().listPanes();
	log("под взглядом по снимку:", [...snapW.entries()].filter(([, p]) => p.watched).map(([id]) => id).join(","));
	ck(snapW.get(watchedPane)?.watched === true, `реальный снимок: watched=true для ${watchedPane}`);
	ck(panes().size > 0 && [...panes()].filter((id) => snapW.get(id)?.watched).length === 1, "в НАШЕй сессии под взглядом ровно одна панель (чужие сессии не считаем)");
	notes.length = 0;
	await start(rootC2, "sessC2");
	await sleep(600);
	ck(alive(watchedPane), `панель под взглядом клиента не закрыта (${watchedPane})`);
	ck(existsSync(join(dC2, "watch.pane")), "её след цел — закроем, когда клиент уйдёт");
	ck(leftovers.some((p) => !alive(p)), "в том же свипе остальные сироты закрыты — watched не выключил уборку");
	ck(notes.length > 0 && notes.every((n) => /\u043c\u0438\u043d \u043d\u0430\u0437\u0430/.test(n)), `у\u0432\u0435\u0434\u043e\u043c\u043b\u0435\u043d\u0438\u0439: ${notes.length}`);
	// клиент ушёл — след\u0443\u044e\u0449\u0438\u0439 с\u0432\u0438\u043f закрывает панель
	T("detach-client", "-s", S);
	try { process.kill(client.pid, "SIGHUP"); } catch {}
	await sleep(1500);
	notes.length = 0;
	await start(rootC2, "sessC2");
	await sleep(600);
	ck(!alive(watchedPane), "клиент откреплён — панель закрыта следующим свипом");
	ck(!existsSync(join(dC2, "watch.pane")), "след снят");
	log(fail ? `FAIL-ов: ${fail}` : "всё зелёное");
}
