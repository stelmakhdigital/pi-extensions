/**
 * Интеграция с НАСТОЯЩИМ tmux (свой сокет, своя сессия — чужие серверы не трогаем).
 * Проверяет то, чего не видно на фикстурах: что формат снимка панелей живой и поля
 * не пусты (tmux 3.7, например, убрал pane_created — на фикстуре это не ловится).
 * Без tmux в системе проверки печатают skip и прогон остаётся зелёным.
 * Запуск: node test/subagents-tmux.test.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const { createTmuxBackend } = jiti("../extensions/subagents/tmux-backend.ts");
const { sweepPaneRecords, isShellCmd, ORPHAN_GRACE_MS } = jiti("../extensions/subagents/index.ts");

const results = [];
async function check(name, fn, skipReason) {
	if (skipReason) return results.push(`skip ${name} (${skipReason})`);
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

const SOCK = `pi-subagents-test-${process.pid}`;
let hasTmux = true;
try { execFileSync("tmux", ["-V"], { encoding: "utf8" }); } catch { hasTmux = false; }
const T = (...args) => execFileSync("tmux", ["-L", SOCK, ...args], { encoding: "utf8" }).trim();
// -f /dev/null: сервер стартует без пользовательского ~/.tmux.conf (default-command и
// remain-on-exit чужой машины иначе подменяют и cmd панелей, и их поведение)
const Tfresh = (...args) => execFileSync("tmux", ["-L", SOCK, "-f", "/dev/null", ...args], { encoding: "utf8" }).trim();

const cases = [];
async function scenario() {
	const dir = mkdtempSync(join(tmpdir(), "sub-tmux-e2e-"));
	try {
		const base = Tfresh("new-session", "-d", "-s", "probe", "-x", "300", "-y", "80", "-P", "-F", "#{pane_id}");
		const shell1 = T("split-window", "-d", "-h", "-t", base, "-P", "-F", "#{pane_id}");
		// tmux may report the wrapping shell before exec; make the intended
		// non-shell fixture deterministic on loaded CI runners too.
		const live = T("split-window", "-d", "-h", "-t", base, "-P", "-F", "#{pane_id}", "exec sleep 300");
		const dead = T("split-window", "-d", "-h", "-t", base, "-P", "-F", "#{pane_id}");
		T("setw", "-t", T("display-message", "-p", "-t", dead, "#{window_id}"), "remain-on-exit", "on");
		T("respawn-pane", "-k", "-t", dead, "false"); // команда выдохнет — панель останется мёртвой
		// ждём pane_dead, а не фиксированный таймаут: на медленной машине 400 мс не хватает
		const waitDead = async () => {
			for (let i = 0; i < 30; i++) {
				const t = await backend.listPanes();
				if (t.get(dead)?.dead) return true;
				await new Promise((r) => setTimeout(r, 100));
			}
			return false;
		};
		// cmd свежей панели несколько миллисекунд может быть пустым/-boot'овым —
		// ждём разборка оболочки, иначе на нагрузке кейс флейкает «оболочка разобрана».
		const waitShellParsed = async () => {
			for (let i = 0; i < 30; i++) {
				const p = (await backend.listPanes()).get(shell1);
				if (p && !p.dead && isShellCmd(p.cmd)) return true;
				await new Promise((r) => setTimeout(r, 100));
			}
			return false;
		};

		const backend = createTmuxBackend({
			env: { TMUX: "1", TMUX_PANE: base },
			runner: (args) => execFileSync("tmux", ["-L", SOCK, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
		});
		assert(await waitDead(), "панель с remain-on-exit стала pane_dead");
		assert(await waitShellParsed(), "оболочка в shell1 не разобрана как оболочка за 3 с");
		const snap = await backend.listPanes();
		assert(snap.size === 4, `на приватном сервере 4 панели, а ${snap.size}`);
		assert([...snap.values()].every((p) => Number.isFinite(p.createdSec) && p.createdSec > 0),
			"создатель снапшота обязан давать ненулевой возраст у ВСЕХ панелей (tmux 3.7 убрал pane_created — якорь session_created)");
		assert([...snap.values()].every((p) => p.watched === false), "без клиента никто не «под взглядом»");
		assert(snap.get(shell1).dead === false && isShellCmd(snap.get(shell1).cmd), "оболочка разобрана как оболочка");
		assert(snap.get(live).dead === false && !isShellCmd(snap.get(live).cmd), "sleep — не оболочка, панель живая");
		assert(snap.get(dead).dead === true, "pane_dead=1 разобрана как мёртвая");

		// следы: mtime = сейчас, а nowMs поднят на grace+ => возраст есть, а якорь возраста (сессия
		// создана только что) всё ещё не позже метки => панели считаются нашими
		const trail = (name, pane) => { const p = join(dir, name); writeFileSync(p, pane + "\n"); };
		trail("shell-1.pane", base);
		trail("shell-2.pane", shell1);
		trail("live.pane", live);
		trail("dead.pane", dead);
		const nowMs = Date.now() + ORPHAN_GRACE_MS + 60_000;
		const calls = [];
		const closed = sweepPaneRecords(dir, snap, nowMs, ORPHAN_GRACE_MS, "", isShellCmd, (id, _f, ageMs) => {
			assert(typeof ageMs === "number" && ageMs >= ORPHAN_GRACE_MS, "возраст доехал до проводки");
			calls.push(id);
			void backend.close({ kind: "pane", target: id });
		});
		const after = await backend.listPanes();
		assert(closed.length === 3 && closed.includes(dead) && closed.includes(base) && closed.includes(shell1),
			`закрыты две оболочки и мёртвая, а не ${JSON.stringify(closed)}`);
		assert(after.has(live) && !after.has(base) && !after.has(shell1) && !after.has(dead), "живая цела, сироты закрыты");
		assert(!existsSync(join(dir, "shell-1.pane")) && existsSync(join(dir, "live.pane")), "следы закрытых сняты, след живого цел");
	} finally {
		try { T("kill-server"); } catch {}
		rmSync(dir, { recursive: true, force: true });
	}
}
cases.push(["tmux e2e: снимок панелей с живого сервера и реальный свип", scenario]);

for (const [name, fn] of cases) await check(name, fn, hasTmux ? undefined : "tmux не установлен");

for (const r of results) console.log(r);
const bad = results.filter((r) => r.startsWith("FAIL"));
console.log(bad.length ? `\n${bad.length} FAIL из ${results.length}` : `\nвсе проверки прошли (${results.length})`);
process.exit(bad.length ? 1 : 0);
