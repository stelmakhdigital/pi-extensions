/**
 * След панели (для уборщика панелей-сирот) и сам уборщик.
 * Чистые политики (paneRecordFile/orphanCandidate/sweepPaneRecords) тестируются
 * напрямую; sweepOrphanPanes — проводка над живым tmux и UI (зависимости
 * передаются параметром, без импорта index.ts).
 */
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import type { MuxBackend, PaneInfo, RunningSubagent } from "./types.ts";

/** Путь следа: у пути активности суффикс `.activity.json` заменяется на `.pane`; в файле одна строка — pane id. */
export function paneRecordFile(activityFile: string): string {
	return activityFile.replace(/\.activity\.json$/, "") + ".pane";
}

/**
 * След пишется сразу после успешного createSurface: панель уже есть, pi ещё
 * может не подняться — след нужен уборщику и в этом случае. Ошибки fs глотаем:
 * след — удобство, а не условие жизни ребёнка.
 */
export function writePaneRecord(r: { activityFile: string }, paneId: string): void {
	try {
		// строка 1 — панель, строка 2 — pid родителя: чужой свип по pid решает,
		// что родитель умер (SIGKILL) и след больше никто не снимет.
		writeFileSync(paneRecordFile(r.activityFile), `${paneId}\n${process.pid}\n`, "utf8");
	} catch {}
}

/** Удаляет след там, где зовётся close; отсутствующий файл — не ошибка (лишний drop допустим). */
export function dropPaneRecord(r: { activityFile: string }): void {
	try {
		unlinkSync(paneRecordFile(r.activityFile));
	} catch {}
}

// ── уборщик панелей-сирот ──

/** Панель закрываем, только если следа старше этого срока: меньше — это легитимный старт. */
export const ORPHAN_GRACE_MS = 120_000;

/** За один свип закрываем не больше N панелей: capture-pane и kill-pane — синхронные execFileSync,
 *  двадцать сирот подряд это ~60 процессов и замороженный UI на секунды. Остаток — в следующий свип. */
export const SWEEP_MAX_CLOSES = 5;

/** Значения pane_current_command, когда в панели снова оболочка (login-форма с дефисом обязательна). */
export const SHELL_COMMANDS: Set<string> = new Set(["zsh", "bash", "sh", "fish", "dash", "login"]);

/** Оболочка ли это: список плюс login-форма (`tmux` показывает её как argv[0] с дефисом). */
export const isShellCmd = (cmd: string): boolean => SHELL_COMMANDS.has(cmd) || cmd.startsWith("-");

/** След указывает на панель, созданную СВЕЖЕЕ метки => pane id переиспользован (сервер tmux
 *  перезапустили). Такую панель не трогаем, а след больше никогда не станет нашим — его снимаем.
 *  Якорь в панели — createdSec: точное время панели (tmux ≤ 3.6) или время её сессии
 *  (tmux 3.7+, где pane_created убран) — в обоих случаях оно не позже самой панели. */
export function trailPointsToForeignPane(p: PaneInfo, nowMs: number, ageMs: number): boolean {
	return p.createdSec > Math.floor((nowMs - ageMs) / 1000) + 2; // допуск округления tmux до секунды
}

/**
 * Кандидат на закрытие: панель мертва ИЛИ в ней снова оболочка, следу старше grace,
 * это не наша панель, панель НЕ моложе следа и в неё никто не смотрит. Возраст — защита от
 * переиспользования pane id: после рестарта tmux-сервера адреса идут с %0, и под нашим следом
 * может сидеть свежая чужая оболочка. Всё, что не оболочка и не мертво (vim, node), живым
 * считаем консервативно — чужое не убиваем.
 * livePanes — панели детей, которых родитель ещё опекает (running, !finished): не закрываем
 * никогда, каким бы cmd ни был. Ребёнок, запущенный через `bash launch.sh`, при job control
 * даёт pane_current_command=bash, а живой pi — его потомок: «оболочка» здесь не признак смерти.
 * Мёртвых опекаемых ловит crash-путь/sentinel в watchTick, уборщик им не нужен.
 */
export function orphanCandidate(o: {
	paneId: string;
	nowMs: number;
	ageMs: number;
	graceMs: number;
	selfPane: string;
	panes: Map<string, PaneInfo>;
	isShell: (cmd: string) => boolean;
	livePanes?: Set<string>;
}): boolean {
	if (o.paneId === o.selfPane) return false;
	if (o.livePanes?.has(o.paneId)) return false; // живой ребёнок — опекаем, не подглядываем по cmd
	const p = o.panes.get(o.paneId);
	if (!p) return false; // панели уже нет — молча уберём след
	if (p.watched) return false; // человек смотрит в панель — не закрываем; уйдёт — закроем в следующий свип
	if (o.ageMs < o.graceMs) return false; // стартующий ребёнок
	if (trailPointsToForeignPane(p, o.nowMs, o.ageMs)) return false; // панель новее следа => не наша
	return p.dead || o.isShell(p.cmd);
}

/**
 * Один свип по следам в dir: побитый след не трогаем вообще, след пропавшей панели
 * убираем молча, кандидата отдаём close (проводка сама делает capture-pane, notify и
 * kill-pane) и только тогда снимаем след. Возвращает закрытые pane id.
 */
export function sweepPaneRecords(
	dir: string,
	panes: Map<string, PaneInfo>,
	nowMs: number,
	graceMs: number,
	selfPane: string,
	isShell: (cmd: string) => boolean,
	close: (paneId: string, trailFile: string, ageMs: number) => boolean | void,
	livePanes?: Set<string>,
): string[] {
	const closed: string[] = [];
	let files: string[] = [];
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".pane"));
	} catch {
		return closed;
	}
	for (const f of files) {
		const file = join(dir, f);
		let paneId = "";
		let ageMs = 0;
		try {
			// первая строка — панель; вторая (pid родителя) здесь не нужна — свой свип
			paneId = readFileSync(file, "utf8").split("\n")[0].trim();
			if (!/^%\d+$/.test(paneId)) continue; // побитый след: ни панели, ни файла не касаемся
			ageMs = nowMs - statSync(file).mtimeMs;
		} catch {
			continue;
		}
		if (!panes.has(paneId)) {
			try { unlinkSync(file); } catch {} // панели нет в tmux — след долой, шума нет
			continue;
		}
		const p = panes.get(paneId)!;
		if (trailPointsToForeignPane(p, nowMs, ageMs)) {
			try { unlinkSync(file); } catch {} // след навсегда чужой — молча снимаем, панели не касаемся
			continue;
		}
		if (!orphanCandidate({ paneId, nowMs, ageMs, graceMs, selfPane, panes, isShell, livePanes })) continue;
		let closedNow: boolean | void;
		try {
			closedNow = close(paneId, f, ageMs);
		} catch {
			continue;
		} // close упал — след остаётся, попробуем в следующий свип
		if (closedNow === false) continue; // close сам снимет след после подтверждения смерти панели
		try { unlinkSync(file); } catch {}
		closed.push(paneId);
	}
	return closed;
}

/** Жив ли процесс (signal 0): EPERM — чужой, но живой. PID переиспользован
 *  новым процессом — «живой», след переживёт ещё один свип: безопасная сторона. */
function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Следы ДРУГИХ сессий этого проекта (root — каталог artifacts/, selfId — наш id
 * сессии): если родитель следа мёртв (SIGKILL — shutdown не отработал), его
 * панели-дети останутся сиротами навсегда, уберём мы. Живой родитель — след
 * чужой, не трогаем; legacy-след без pid — родителя не доказать, не трогаем.
 */
export function sweepForeignTrails(
	root: string,
	selfId: string,
	panes: Map<string, PaneInfo>,
	nowMs: number,
	graceMs: number,
	selfPane: string,
	isShell: (cmd: string) => boolean,
	isPidAlive: (pid: number) => boolean,
	livePanes: Set<string>,
	close: (paneId: string, trailFile: string, ageMs: number) => boolean | void,
): string[] {
	const closed: string[] = [];
	let sessions: string[] = [];
	try {
		sessions = readdirSync(root).filter((d) => d !== selfId);
	} catch {
		return closed;
	}
	for (const s of sessions) {
		let files: string[] = [];
		const dir = join(root, s);
		try {
			files = readdirSync(dir).filter((f) => f.endsWith(".pane"));
		} catch {
			continue;
		}
		for (const f of files) {
			const file = join(dir, f);
			let paneId = "";
			let pid = 0;
			let ageMs = 0;
			try {
				const lines = readFileSync(file, "utf8").split("\n");
				paneId = (lines[0] ?? "").trim();
				pid = Number((lines[1] ?? "").trim());
				if (!/^%\d+$/.test(paneId) || !Number.isInteger(pid) || pid <= 0) continue; // legacy/побитый — не трогаем
				if (isPidAlive(pid)) continue; // живой родитель следит сам
				ageMs = nowMs - statSync(file).mtimeMs;
			} catch {
				continue;
			}
			if (!panes.has(paneId)) {
				try { unlinkSync(file); } catch {} // панели нет — след долой
				continue;
			}
			const p = panes.get(paneId)!;
			if (trailPointsToForeignPane(p, nowMs, ageMs)) continue; // под следом свежая чужая панель — не наша
			if (!orphanCandidate({ paneId, nowMs, ageMs, graceMs, selfPane, panes, isShell, livePanes })) continue;
			let closedNow: boolean | void;
			try {
				closedNow = close(paneId, `${s}/${f}`, ageMs);
			} catch {
				continue;
			}
			if (closedNow === false) continue;
			try { unlinkSync(file); } catch {}
			closed.push(paneId);
		}
	}
	return closed;
}

/**
 * Уборка НАШИХ осиротевших панелей: след → один снимок панелей → кандидата закрыть,
 * хвост экрана в уведомление. Чужие панели (не из нашего каталога следов) не трогаем никогда.
 */
let sweepInFlight = false;

export interface OrphanSweepEnv {
	/** Уведомление в UI родителя (нет UI — свип молча чистит следы). */
	notify: (text: string, level: "info" | "warning" | "error") => void;
}

export async function sweepOrphanPanes(
	env: OrphanSweepEnv,
	b: MuxBackend,
	dir: string | undefined,
	running: Map<string, RunningSubagent>,
): Promise<void> {
	// session_start и тиковый свип могут пересечься: второй заход ничего нового не увидит,
	// а синхронные tmux-вызовы сложились бы в очередь на паузу UI.
	if (sweepInFlight) return;
	sweepInFlight = true;
	try {
		if (!dir) return;
		const panes = await b.listPanes();
		if (panes.size === 0) return; // tmux не ответил (или панелей нет) — решений не принимаем
		const self = process.env.TMUX_PANE ?? "";
		// Панели живых детей, за которыми следим отсюда: у запуска через bash лидер группы —
		// bash, и tmux показывает cmd=bash даже когда pi внутри жив. Для уборщика они невидимы.
		const livePanes = new Set(
			[...running.values()].filter((r) => !r.finished && r.surface.target).map((r) => r.surface.target),
		);
		let quota = SWEEP_MAX_CLOSES;
		const now = Date.now();
		const closeCb = (baseDir: string) => (paneId: string, trailFile: string, ageMs: number) => {
			if (quota-- <= 0) throw new Error("квота свипа исчерпана — остаток в следующий свип");
			const who = trailFile.replace(/\.pane$/, "").replace(/-[^-]+$/, "");
			// capture-pane до kill-pane: бэкенд выполняет tmux-вызов синхронно внутри, поэтому
			// порядок вызовов здесь и есть порядок действий в tmux (уведомление придёт следом).
			void b.captureTail({ kind: "pane", target: paneId }, 8).then((tail) => {
				env.notify(`subagents: закрыл панель ${paneId} (${who}): pi вышел ${Math.max(1, Math.round(ageMs / 60_000))} мин назад · ${tail.trimEnd().split("\n").slice(-3).join(" \u23ce ")}`, "info");
			});
			// shortcut был: close глотает ошибки kill-pane, след снимался всегда —
			// живая панель без следа становилась невидима уборщику навсегда.
			// Теперь след снимается только после подтверждения отсутствия панели;
			// не подтвердилось — след жив, следующий свип повторит попытку.
			void (async () => {
				await b.close({ kind: "pane", target: paneId });
				if (await b.isAlive({ kind: "pane", target: paneId })) return;
				try {
					unlinkSync(join(baseDir, trailFile));
				} catch {}
			})().catch(() => {});
			return false;
		};
		sweepPaneRecords(dir, panes, now, ORPHAN_GRACE_MS, self, isShellCmd, closeCb(dir), livePanes);
		// Следы других сессий этого проекта: родитель мёртв (pid) — его сироты
		// больше никто не уберёт, живой — не трогаем.
		sweepForeignTrails(join(dir, ".."), basename(dir), panes, now, ORPHAN_GRACE_MS, self, isShellCmd, pidAlive, livePanes, closeCb(join(dir, "..")));
	} finally {
		sweepInFlight = false;
	}
}
