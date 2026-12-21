/**
 * injection-guard, слой 3: эскалация опасных действий в окне недоверия
 * (таблица эскалаций и «пол», который не снимает даже yolo). Перенесено из
 * index.ts без изменения поведения.
 */
import { egressWithSecret } from "./exfil.ts";

/** Правка собственных файлов агента — самый успешный вектор инъекции. */
const SELF_MOD_RE =
	/(^|[\s/"'])?(AGENTS\.md|CLAUDE\.md|\.pi\/(settings|agents|extensions|skills)|\.pi\/agents\/|guard-state\.json|\.dir-guard\.json|\.text-guard\.json|\.injection-guard\.json|\.sandbox|extensions\/[A-Za-z0-9._-]+\/)/;

const INSTALL_RE = /\b(npm|pnpm|yarn|bun|pip|pip3|uv|cargo|composer|gem|go)\b\s+(install|add|get|publish)\b/i;
const GIT_PUSH_RE = /\bgit\b[^\n]*\bpush\b/i;

export type Escalation = { what: string; floor: boolean };

/** floor: true — спрашиваем/блокируем даже в yolo (автономная сессия не довод). */
export function escalationFor(text: string): Escalation | undefined {
	if (SELF_MOD_RE.test(text)) return { what: "правка файлов агента (промпт, настройки, guard'ы)", floor: true };
	const egress = egressWithSecret(text);
	if (egress) return { what: "отправка секретов наружу", floor: true };
	if (INSTALL_RE.test(text)) return { what: "установка пакета из сети", floor: false };
	if (GIT_PUSH_RE.test(text)) return { what: "git push", floor: false };
	return undefined;
}
