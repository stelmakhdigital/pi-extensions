/**
 * injection-guard, слой 2 «секрет + сеть»: корреляция сетевого ухода с чтением
 * секретов и резервная проверка пути к секретам вне CWD. Перенесено из index.ts
 * без изменения поведения.
 */
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { findSecretMentions, isSecretPath } from "../secret-paths.ts";
import { commandSegments } from "../shell-parse.ts";

/** Сетевой вывод: команда, которая что-то достала извне (по строке команды). */
export const NET_RE =
	/\b(curl|wget|httpie|nc|ncat|netcat|telnet|scp|sftp|rsync|ftp)\b|\bgit\b[^\n]*\b(clone|fetch|pull)\b|\b(npm|pnpm|yarn|bun|pip|pip3|uv|cargo|composer|gem|go)\b\s+(install|add|get|view|search)\b|\b(docker|podman)\s+pull\b|https?:\/\//i;

/*
 * Уход данных наружу = сетевой клиент + то, что он отправляет (аргумент «вот
 * данные» или URL-адрес). Два условия держатся раздельно: `grep -F` — не отправка,
 * `sed s|https://…|…| README.md` — не клиент. Раньше весь матчер висел на голом
 * `https?://`, и «корреляция» блокировала правку доков, а `curl -d @секрет`
 * пропускала бы без URL (одинарные дефисы в старый класс не попадали).
 */
const NET_SEND_RE = /\b(curl|wget|scp|sftp|nc|ncat|rsync|axel|aria2c)\b/i;
const PURE_SEND_RE = /\b(scp|sftp|nc|ncat)\b/i; // пересылают всегда, «аргумента с данными» у них нет
const SEND_DATA_RE = /-{1,2}(?:data(?:-binary)?|F|form|upload-file|T|d)\b|\bPOST\s|https?:\/\//i;

/** Упоминания секретов в тексте, если там же есть сетевой уход с данными. */
export function egressWithSecret(text: string): string[] | undefined {
	const mentions = findSecretMentions(text);
	if (!mentions.length) return undefined;
	return PURE_SEND_RE.test(text) || (NET_SEND_RE.test(text) && SEND_DATA_RE.test(text)) ? mentions : undefined;
}

/** read/write/edit — путь вне CWD с секретом (резерв, когда dir-guard выключен). */
export function secretTarget(event: ToolCallEvent, cwd: string): string | undefined {
	if (isToolCallEventType("bash", event)) {
		const cmd = String(event.input.command ?? "");
		if (!egressWithSecret(cmd)) return;
		// Корреляция в пределах одной команды: `sed ... https://x; grep auth.json README` —
		// две независимые команды в одном вызове, а не вывод секрета в сеть.
		const segments = commandSegments(cmd).map((argv) => argv.join(" "));
		for (const segment of segments.length ? segments : [cmd]) {
			const mentions = egressWithSecret(segment);
			if (mentions) return `${mentions.join(", ")} + сетевой уход`;
		}
		return undefined;
	}
	if (!isToolCallEventType("read", event) && !isToolCallEventType("write", event) && !isToolCallEventType("edit", event)) return;
	const p = String(event.input.path ?? "");
	if (!p) return;
	const root = path.resolve(cwd);
	const abs = p.startsWith("~") ? path.join(process.env.HOME ?? "", p.slice(1)) : path.resolve(root, p);
	if (!abs.startsWith(root + path.sep) && isSecretPath(abs)) return `секрет вне рабочей директории: ${p}`;
	return undefined;
}
