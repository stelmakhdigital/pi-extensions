/**
 * tmux backend for subagent surfaces.
 *
 * Every interaction with tmux goes through a single runner (execFileSync by
 * default) so tests can assert the exact command-line arrays without touching
 * a real server.
 */
import { execFileSync } from "node:child_process";
import { MuxBackend, PaneInfo } from "./types.ts";

export type TmuxRunner = (args: string[]) => string;

export interface TmuxBackendOptions {
	/** Injectable tmux executor (testing). Defaults to execFileSync("tmux", ...). */
	runner?: TmuxRunner;
	/** Pane to split from. Defaults to $TMUX_PANE (the pane this pi runs in). */
	sourcePane?: string;
	env?: NodeJS.ProcessEnv;
}

export function createTmuxBackend(options: TmuxBackendOptions = {}): MuxBackend {
	const env = options.env ?? process.env;
	const sourcePane = options.sourcePane ?? env.TMUX_PANE ?? "";
	const runner: TmuxRunner =
		options.runner ??
		((args) => execFileSync("tmux", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));

	function tmux(...args: string[]): string {
		return runner(args).trim();
	}

	const id = "tmux";

	return {
		id,

		async probe() {
			if (!env.TMUX) return { ok: false, detail: "pi is not running inside tmux" };
			try {
				tmux("list-sessions");
				return { ok: true };
			} catch (err) {
				return { ok: false, detail: `tmux unavailable: ${(err as Error).message}` };
			}
		},

		async createSurface({ name, sourcePane: override }: { name: string; sourcePane?: string }) {
			const targetPane = override ?? sourcePane;
			if (!env.TMUX || !targetPane) {
				throw new Error(
					"Subagents require pi to run inside tmux. Start pi with: tmux new -A -s pi 'pi'",
				);
			}
			const out = tmux(
				"split-window",
				"-d",
				"-h",
				"-t",
				targetPane,
				"-P",
				"-F",
				"#{window_id} #{pane_id}",
			);
			const [windowId, paneId] = out.split(" ");
			if (!windowId?.startsWith("@") || !paneId?.startsWith("%")) {
				throw new Error(`Unexpected tmux split-window output: ${out}`);
			}
			try {
				tmux("rename-window", "-t", windowId, name);
			} catch {
				// Cosmetic; surface is usable regardless.
			}
			try {
				// Re-splitting the same parent pane yields 50/25/25/… sizes;
				// tiled re-equalizes all panes in the window.
				tmux("select-layout", "-t", windowId, "tiled");
			} catch {
				// Cosmetic; surface is usable regardless.
			}
			return { kind: "pane", target: paneId };
		},

		async sendCommand(surface, scriptPath) {
			// Launch is always a pre-built script file: zero shell quoting,
			// and the artifact remains on disk for debugging.
			tmux("send-keys", "-t", surface.target, "-l", `bash ${scriptPath}`);
			tmux("send-keys", "-t", surface.target, "C-m");
		},

		async sendText(surface, text) {
			tmux("send-keys", "-t", surface.target, "-l", text.replace(/\n/g, " "));
			tmux("send-keys", "-t", surface.target, "C-m");
		},

		async sendEscape(surface) {
			tmux("send-keys", "-t", surface.target, "Escape");
		},

		async isAlive(surface) {
			try {
				tmux("list-panes", "-t", surface.target, "-F", "#{pane_id}");
				return true;
			} catch {
				return false;
			}
		},

		async captureTail(surface, lines = 10) {
			try {
				return tmux("capture-pane", "-p", "-t", surface.target, "-S", `-${lines}`);
			} catch {
				return "";
			}
		},

		// Один вызов на весь свип: capture-pane сюда не входит (он дорог и нужен только
		// в момент закрытия). tmux недоступен или панелей нет — пустая карта, уборщик молчит.
		async listPanes() {
			const out = new Map<string, PaneInfo>();
			let raw = "";
			try {
				raw = tmux(
					"list-panes",
					"-a",
					"-F",
					"#{pane_id}|#{pane_dead}|#{pane_current_command}|#{pane_created}|#{session_attached}|#{window_active}|#{pane_active}|#{session_created}",
				);
			} catch {
				return out;
			}
			for (const line of raw.split("\n")) {
				const [id, dead, cmd = "", created = "", attached = "", winActive = "", paneActive = "", sessCreated = ""] = line.split("|");
				// Якорь возраста: pane_created НЕТ в tmux 3.7 (пустая строка у всех панелей, в списке
				// форматов man его тоже нет), тогда берём session_created — он не позже самой
				// панели и по-прежнему ловит переиспользование id после рестарта сервера.
				const createdSec = Number(created !== "" ? created : sessCreated);
				// Возраст — условие безопасности. tmux не дал его (оба пусты/не число/ноль) =>
				// панель не верифицируема: не добавляем её в снимок, уборщик по такому id
				// решений не принимает (пустой снимок = свип молчит).
				if (!id?.startsWith("%") || !Number.isFinite(createdSec) || createdSec <= 0) continue;
				out.set(id, {
					dead: dead === "1",
					cmd,
					createdSec,
					// «в панель смотрят»: клиент прикреплён к сессии + это активное окно + активная панель
					watched: attached === "1" && winActive === "1" && paneActive === "1",
				});
			}
			return out;
		},

		async close(surface) {
			try {
				// Capture the window first: after kill-pane the pane target is gone.
				let windowId = "";
				try {
					windowId = tmux("display-message", "-p", "-t", surface.target, "#{window_id}");
				} catch {}
				tmux("kill-pane", "-t", surface.target);
				if (windowId) {
					// Rebalance remaining panes (no-op if the window died).
					try {
						tmux("select-layout", "-t", windowId, "tiled");
					} catch {}
				}
			} catch {
				// Already gone.
			}
		},

		async batchStatus(surfaces) {
			// Сбой tmux БРОСАЕМ, а не превращаем в «все мертвы»: вызывающий отличает
			// «нет данных» от «панель мертва»; молчаливый all-false убивал живые панели
			// детей одним неудачным exec.
			const out = tmux("list-panes", "-s", "-F", "#{pane_id}");
			const alive = new Set(out.split("\n").filter(Boolean));
			const result = new Map<string, boolean>();
			for (const surface of surfaces) result.set(surface.target, alive.has(surface.target));
			return result;
		},
	};
}
