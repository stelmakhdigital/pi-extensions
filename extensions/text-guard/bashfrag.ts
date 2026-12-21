import { scopeForPath, type Scope } from "./config.ts";

// ---------------------------------------------------------------------------
// Извлечение текста
// ---------------------------------------------------------------------------

/**
 * Код → текст «только комментарии»: длина и число строк сохраняются (важно для
 * номеров строк в причинах), всё вне комментариев скрывается. Эвристика по
 * началу строки (//, /*, #) — содержимое строк не анализируется, поэтому URL
 * в коде («https://…») не даёт ложных «комментариев».
 */
export function codeToCommentsOnly(text: string): string {
	const out: string[] = [];
	let inBlock = false;
	for (const line of text.split(/\r?\n/)) {
		if (inBlock) {
			const end = line.indexOf("*/");
			if (end === -1) {
				out.push(line);
				continue;
			}
			out.push(line.slice(0, end + 2));
			inBlock = false;
			continue;
		}
		const trimmed = line.trimStart();
		const offset = line.length - trimmed.length;
		if (trimmed.startsWith("/*")) {
			const body = trimmed.slice(2);
			const end = body.indexOf("*/");
			if (end === -1) {
				inBlock = true;
				out.push(line.slice(0, offset) + body);
			} else {
				out.push(line.slice(0, offset) + body.slice(0, end + 2));
			}
			continue;
		}
		if (trimmed.startsWith("//") || trimmed.startsWith("#")) {
			out.push(line);
			continue;
		}
		out.push("");
	}
	return out.join("\n");
}

export type Fragment = { text: string; scope: Scope; what: string };

/**
 * Извлекает «текстовые» фрагменты bash-команды:
 * - сообщения `git commit -m` (и `gh pr/issue create --title/--body`);
 * - содержимое heredoc (cat/tee/… > file <<EOF);
 * - `echo/printf … > file`.
 * Целевой файл определяет scope (по расширению); без цели — plain.
 */
export function extractBashFragments(command: string): Fragment[] {
	const out: Fragment[] = [];
	const lines = command.split(/\r?\n/);

	const pushQuoted = (raw: string, scope: Scope, what: string) => {
		const t = raw.replace(/^['"]|['"]$/g, "").replace(/\\(["'])/g, "$1");
		if (t.trim()) out.push({ text: t, scope, what });
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];

		// git commit -m "…" / gh pr create --title "…"
		if (/\b(?:git\s+commit|gh\s+(?:pr|issue)\s+create)\b/.test(line)) {
			for (const m of line.matchAll(/(?:-m|--message|--message=|--title=|--body=)\s*("((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s]+))/g)) {
				const raw = m[2] ?? m[3] ?? m[4] ?? "";
				pushQuoted(raw, "commit", "коммит");
			}
		}

		// heredoc: цель после > / >> (или tee file) определяет scope
		const hd = line.match(/<<-?\s*(['"]?)(\w+)\1/);
		if (hd) {
			const tag = hd[2];
			const target =
				line.match(/>?\s*([^\s"'<>|]+)\s*<</)?.[1] ??
				line.match(/\btee\b[^\s]*\s+([^\s"'<>|]+)\s*<</)?.[1];
			const scope = target ? scopeForPath(target) : "plain";
			const body: string[] = [];
			for (let j = i + 1; j < lines.length; j++) {
				if (lines[j].trim() === tag) {
					i = j;
					break;
				}
				body.push(lines[j]);
			}
			if (body.length) {
				out.push({ text: body.join("\n"), scope, what: target ? `heredoc → ${target}` : "heredoc" });
			}
			continue;
		}

		// echo/printf … > file
		if (/\b(?:echo|printf)\b/.test(line) && />{1,2}/.test(line)) {
			const m = line.match(/\b(?:echo|printf)\s+(.+?)\s*>{1,2}\s*([^\s"'<>|]+)\s*$/);
			if (m) pushQuoted(m[1], scopeForPath(m[2]), `echo → ${m[2]}`);
		}
	}
	return out;
}
