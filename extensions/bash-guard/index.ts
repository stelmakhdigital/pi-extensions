import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { IS_SUBAGENT, loadGuard, saveGuard, shouldResetGuards } from "../guard-state.ts";
import { isYolo } from "../yolo-mode.ts";
import { sandboxIsolates } from "../sandbox-state.ts";
import { analyzeBashCommand } from "./analyzer.ts";
import { promptRunOrAbort } from "./dialog.ts";
import { floorMatch, HEADLESS_BLOCKED, MAIN_DISABLED_BLOCKED } from "./floor.ts";

// Re-export: тесты (test/bash-guard-*.test.mjs, test/smoke.test.mjs) импортируют эти
// имена напрямую из index.ts.
export { analyzeBashCommand } from "./analyzer.ts";
export { floorMatch, HEADLESS_BLOCKED, MAIN_DISABLED_BLOCKED } from "./floor.ts";
export type { FloorRule } from "./floor.ts";

/**
 * Перехватывает вызовы инструмента `bash` и применяет разную защиту в зависимости
 * от того, интерактивная ли сессия (главная) или нет (субагент).
 *
 * Анализ: shell-quote построчно (перенос строки — не обход), рекурсия во вложенные
 * `sh -c`/`bash -c` (глубина ≤ 2), строгая проверка флагов (не substring по путям).
 * Read-only git (status/log/diff/…) не спрашивается по умолчанию;
 * --bash-guard-git-strict возвращает режим «спрашивать на любой git».
 */

// PI_SUBAGENT_DEPTH равен 0 (или не задан) в главной сессии и >= 1 в процессах субагентов.
// Поведение зависит от этого: интерактивный запрос в главной сессии, жёсткий блок
// катастрофических операций в субагентах (где stdin — /dev/null и UI недоступен).
const _isSubagent = IS_SUBAGENT;

// Предупреждение, показываемое через ctx.ui.setStatus, когда bash-guard отключён.
// Pi объединяет статусы всех расширений в одну строку, сортируя их по алфавиту по ключу, поэтому:
//
// - Ключ начинается с пробела, чтобы сортироваться раньше любых буквенных ключей
//   других расширений — предупреждение не обрежется (truncateToWidth режет справа).
// - Текст намеренно НЕ выравнивается по полной ширине — это вытолкнуло бы
//   статусы других расширений за экран при обрезке.
// - Фон задан truecolor-красным (#FF0000), а не базовым цветом палитры 41
//   (терминалы переназначают его по теме, часто он выглядит коричнево-оранжевым).
// - NBSP (U+00A0) внутри предупреждения, потому что sanitizeStatusText в футере
//   схлопывает повторяющиеся ASCII-пробелы через / +/g.
// "z-" в начале ключа — бейдж после иконок graft/другие расширения (футер сортирует ключи по localeCompare: цифры/символы — ПЕРЕД буквами)
const BASH_GUARD_STATUS_KEY = " z-bash-guard";

export default function (pi: ExtensionAPI) {
	// yolo проверяется в хендлере: `/yolo` работает в обе стороны.
	if (_isSubagent) {
		// Режим субагента: жёсткий блок катастрофических операций, без запросов.
		pi.on("tool_call", async (event) => {
			if (isYolo()) return;
			if (!isToolCallEventType("bash", event)) return;
			const command = event.input.command;
			const hit = floorMatch(command, HEADLESS_BLOCKED);
			if (hit) {
				return {
					block: true,
					reason:
						`Заблокировано bash-guard: ${hit.reason}. ` +
						"Это неинтерактивная сессия субагента — катастрофические операции запрещены. " +
						"Предложи более безопасный вариант или попроси родительского агента уточнить у пользователя.",
				};
			}
		});
		return;
	}

	// Режим главной сессии: интерактивные запросы.
	pi.registerFlag("bash-guard-auto-allow", {
		description: "Если задан, bash-guard не будет блокировать при отсутствии UI (неинтерактивные режимы).",
		type: "boolean",
		default: false,
	});

	pi.registerFlag("bash-guard-disabled", {
		description: "Запустить сессию с отключённым bash-guard (автономный режим; «пол» жёсткого блока всё равно действует).",
		type: "boolean",
		default: false,
	});

	pi.registerFlag("bash-guard-git-strict", {
		description: "Строгий git-режим: спрашивать на ЛЮБУЮ git-команду, включая read-only (status/log/diff/…)",
		type: "boolean",
		default: false,
	});

	// Переключатели персистентны: <agentDir>/guard-state.json (переживает /reload
	// и продолжение pi -c; новая сессия pi стартует с дефолтом — сброс в session_start).
	let disabled = Boolean(loadGuard("bash-guard").disabled);
	let rmAllowed = Boolean(loadGuard("bash-guard").rmAllowed);

	// Бейдж в футер: собираем активные отключения; пусто → сбрасываем статус.
	const refreshStatus = (ctx: any) => {
		const { theme } = ctx.ui;
		const parts: string[] = [];
		if (disabled) parts.push(theme.bg("toolErrorBg", theme.bold(theme.fg("error", " ⚠ BG OFF "))));
		if (rmAllowed) parts.push(theme.bg("toolErrorBg", theme.bold(theme.fg("error", " 🗑 RM OFF "))));
		ctx.ui.setStatus(BASH_GUARD_STATUS_KEY, parts.length ? parts.join("") : undefined);
	};

	pi.on("session_start", async (event, ctx) => {
		// Новая сессия (startup с пустой историей, new) → дефолт (вся защита ON) + persist;
		// продолжение (pi -c / --session / resume / reload / fork) → сохранённое состояние.
		// Субагент не сбрасывает.
		if (!_isSubagent && shouldResetGuards(event, ctx)) {
			disabled = false;
			rmAllowed = false;
			saveGuard("bash-guard", { disabled, rmAllowed });
		}
		if (pi.getFlag("bash-guard-disabled") === true && !disabled) {
			disabled = true;
			saveGuard("bash-guard", { disabled });
		}
		refreshStatus(ctx);
	});

	pi.registerCommand("bash-guard", {
		description: "Переключить bash-guard между интерактивным (по умолчанию) и отключённым (автономным) режимом для этой сессии.",
		handler: async (_args, ctx) => {
			disabled = !disabled;
			saveGuard("bash-guard", { disabled });
			refreshStatus(ctx);
			if (disabled) {
				ctx.ui.notify(
					"bash-guard ОТКЛЮЧЁН (запомнено: переживёт /reload и pi -c; новая сессия pi стартует с дефолтом). Катастрофические операции по-прежнему блокируются жёстко. Снова выполни /bash-guard, чтобы включить.",
					"warning",
				);
			} else {
				ctx.ui.notify("bash-guard снова включён.", "info");
			}
		},
	});

	pi.registerCommand("bash-guard:rm", {
		description: "Переключить запрет rm для этой сессии: агент сможет удалять файлы (тесты, tmp) без подтверждения и без жёсткого блока в автономном режиме.",
		handler: async (_args, ctx) => {
			rmAllowed = !rmAllowed;
			saveGuard("bash-guard", { rmAllowed });
			refreshStatus(ctx);
			ctx.ui.notify(
				rmAllowed
					? "bash-guard: rm ОТКЛЮЧЁН на эту сессию — удаление файлов разрешено без подтверждения. Снова выполни /bash-guard:rm, чтобы вернуть защиту."
					: "bash-guard: защита rm снова включена.",
				rmAllowed ? "warning" : "info",
			);
		},
	});

	// Защита от раздражающих циклов повторных попыток: если команду недавно отменили, блокируем её автоматически.
	const recentlyAborted = new Map<string, number>();
	const ABORT_REMEMBER_MS = 60_000;
	// Ключ нормализуем (схлопываем пробелы), чтобы `rm -rf  x` не была «новой» командой.
	const normalizeCmd = (c: string) => c.replace(/\s+/g, " ").trim();
	const directAskHint = (disabled: boolean) =>
		disabled
			? "Включи bash-guard через /bash-guard и подтверди интерактивно, или предложи более безопасный вариант."
			: "Предложи более безопасный вариант или вынеси операцию за пределы песочницы (попроси пользователя запустить её саму).";

	pi.on("tool_call", async (event, ctx) => {
		// yolo: ни запросов, ни блоков, «пол» тоже снят по явному запросу
		// пользователя (см. extensions/yolo).
		if (isYolo()) return;
		if (!isToolCallEventType("bash", event)) return;

		const command = event.input.command;

		// Без интерактивного вопроса команда живёт на «полу»: так работает
		// автономный режим, и то же даётся команде, которую sandbox возьмёт в
		// изоляцию (состояние песочницы спрашивают через sandboxIsolates, а не по
		// тексту: обёртки на этом этапе ещё нет). «Пол» остаётся в обоих случаях —
		// изоляция закрывает хост, но рабочий каталог внутри неё доступен на запись.
		if (disabled || sandboxIsolates(ctx)) {
			// /bash-guard:rm снимает только rm-правила (rm -r, find -delete)
			const rules = rmAllowed ? MAIN_DISABLED_BLOCKED.filter((r) => !r.rmOnly) : MAIN_DISABLED_BLOCKED;
			const hit = floorMatch(command, rules);
			if (hit) {
				return {
					block: true,
					reason:
						`Заблокировано bash-guard («пол» ${disabled ? "автономного режима" : "команд в песочнице"}): ${hit.reason}. ` +
						"Этот шаблон слишком разрушителен: ни песочница, ни автономный режим не защищают то, что внутри них. " +
						directAskHint(disabled),
				};
			}
			return;
		}

		const risk = analyzeBashCommand(command, 0, pi.getFlag("bash-guard-git-strict") === true, rmAllowed);
		if (!risk) return;

		const now = Date.now();
		// Подчищаем просроченные записи (карта маленькая, проход дешёвый)
		for (const [k, t] of recentlyAborted) {
			if (now - t >= ABORT_REMEMBER_MS) recentlyAborted.delete(k);
		}
		const key = normalizeCmd(command);
		const lastAbort = recentlyAborted.get(key);
		if (lastAbort && now - lastAbort < ABORT_REMEMBER_MS) {
			return {
				block: true,
				reason:
					"Заблокировано bash-guard: команда недавно была отменена пользователем. Уточни у пользователя более безопасный вариант; не повторяй ту же команду.",
			};
		}

		if (!ctx.hasUI && pi.getFlag("bash-guard-auto-allow")) {
			// Неинтерактивный режим: разрешаем при явном запросе.
			return;
		}

		const choice = await promptRunOrAbort(ctx, command, risk);
		if (choice === "run") return;

		recentlyAborted.set(key, now);
		return {
			block: true,
			reason:
				"Заблокировано пользователем через bash-guard (потенциально разрушительная команда). Уточни подтверждение у пользователя или предложи безопасную альтернативу.",
		};
	});
}
