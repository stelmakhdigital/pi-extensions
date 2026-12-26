/**
 * system-rules: переносимость харнесс-правил через пакет.
 *
 * Канонический текст лежит рядом (APPEND_SYSTEM.md) и приезжает на любую машину
 * вместе с `pi update --extensions`. На каждом before_agent_start дописываем
 * его в конец system prompt этого хода — без записи в agentDir и без гонки
 * «расширение загрузилось после того, как pi прочитал файл».
 *
 * Дедупликация: если machine-local `~/.pi/agent/APPEND_SYSTEM.md` уже
 * подхвачен pi, маркер виден в отрендеренном промпте — не дублируем.
 * Нет файла рядом с расширением — молча ничего не делаем (fail-open,
 * промпт остаётся дефолтным).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Маркер = первая строка APPEND_SYSTEM.md; меняется вместе с ней.
const MARKER = "# Правила перенесены из Codex";

export default function (pi: ExtensionAPI) {
	if (typeof (pi as any).getFlag === "function") {
		try {
			pi.registerFlag("system-rules-disabled", {
				description: "Запустить сессию без дописки правил репозитория в system prompt.",
				type: "boolean",
				default: false,
			});
			if (pi.getFlag("system-rules-disabled") === true) return;
		} catch {
			/* хост без флагов — работаем с правилами по умолчанию */
		}
	}

	let rules = "";
	try {
		rules = readFileSync(fileURLToPath(new URL("./APPEND_SYSTEM.md", import.meta.url)), "utf8").trim();
	} catch {
		return;
	}

	pi.on("before_agent_start", (event) => {
		if (event.systemPrompt.includes(MARKER)) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${rules}` };
	});
}
