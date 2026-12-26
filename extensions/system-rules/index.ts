/**
 * system-rules: переносимость харнесс-правил через пакет.
 *
 * Канонические тексты лежат рядом (APPEND_SYSTEM.md, AGENTS.md) и приезжают на
 * любую машину вместе с `pi update --extensions`. На каждом before_agent_start
 * дописываем недостающее в конец system prompt этого хода — без записи в
 * agentDir и без гонки «расширение загрузилось после того, как pi прочитал файл».
 *
 * Дедупликация (machine-local всегда важнее пакетного):
 * - APPEND_SYSTEM.md: pi подшивает machine-local файл в сам промпт — если
 *   маркер виден в отрендеренном systemPrompt, не дублируем;
 * - AGENTS.md: pi инжектит его отдельным instructions-блоком (не в промпт),
 *   поэтому смотрим на файл: есть в agentDir — машина закрыта, не трогаем;
 *   нет — дописываем пакетный текст в промпт.
 *
 * Нет файла рядом с расширением — молча ничего не делаем (fail-open).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Маркеры = первые строки соответствующих файлов; меняются вместе с ними.
const APPEND_MARKER = "# Правила перенесены из Codex";
const AGENTS_MARKER = "# Правила работы";

function loadText(name: string): string {
	try {
		return readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8").trim();
	} catch {
		return "";
	}
}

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

	const appendText = loadText("APPEND_SYSTEM.md");
	const agentsText = loadText("AGENTS.md");
	if (!appendText && !agentsText) return;

	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

	pi.on("before_agent_start", (event) => {
		let prompt = event.systemPrompt;
		let changed = false;
		if (appendText && !prompt.includes(APPEND_MARKER)) {
			prompt = `${prompt}\n\n${appendText}`;
			changed = true;
		}
		// Machine-local AGENTS.md (любого содержимого) имеет приоритет: pi сам
		// инжектит его, пакетный текст поверх него был бы дублем или спором.
		if (agentsText && !existsSync(join(agentDir, "AGENTS.md")) && !prompt.includes(AGENTS_MARKER)) {
			prompt = `${prompt}\n\n${agentsText}`;
			changed = true;
		}
		return changed ? { systemPrompt: prompt } : undefined;
	});
}
