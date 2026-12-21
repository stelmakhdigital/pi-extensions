/**
 * injection-guard, слой 4: маскирование значений секретов в выводе инструментов
 * (redact-политика: формы ключей, дампы env, пароль в URL, `КЛЮЧ=значение`).
 * Перенесено из index.ts без изменения поведения.
 */

/** off — ничего; bash — только вывод bash (дефолт); all — bash + внешние инструменты. */
export type RedactScope = "off" | "bash" | "all";

/**
 * Формы секретов: только с явным префиксом/каркасом. Голые 40-hex и base64 не
 * трогаем сознательно — это git sha и обычные данные, а не ключи.
 */
const SECRET_SHAPES: Array<[string, RegExp]> = [
	["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
	["github-token", /\bgh[pousr]_[A-Za-z0-9]{36,255}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/g],
	["slack-token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g],
	["google-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
	["openai-key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9]{20,}\b/g],
	["gitlab-token", /\bglpat-[A-Za-z0-9_-]{15,}\b/g],
	["npm-token", /\bnpm_[A-Za-z0-9]{36}\b/g],
	["stripe-key", /\b[sp]k_(?:live|test)_[A-Za-z0-9]{20,}\b/g],
	["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
	["private-key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g],
];

/**
 * Пароль в строке подключения: postgres://user:hunter2@host -> user:[скрыто]@host.
 * `@` после значения обязателен и `/` внутри запрещён: без этого маскировался
 * любой `http://host:4317/путь` (порт принимался за пароль — 331 ложный хит за
 * неделю, модель один раз перенесла `[скрыто:url-password]` в исходник).
 * shortcut: пароль с `/` внутри не маскируется; в дампах такие значения обычно
 * URL-encoded (%2F), ложных проходов из-за этого не наблюдалось.
 */
const URL_PASSWORD_RE = /(:\/\/[^/\s:@"']{1,64}:)([^/\s@"']{4,})@/g;

/**
 * Кандидаты `КЛЮЧ=значение`; имя всё равно проверяется ASSIGN_KEY_RE. Скобки
 * намеренно вне класса значения: иначе матчится код, а не секрет
 * (`tokens: Token[]`, `secrets: Record<string, string>`), и модель правит файл по
 * тексту, которого на диске нет. Значения ключей живут в [A-Za-z0-9+/=._-].
 */
const ASSIGN_RE =
	/\b([A-Za-z0-9_]*(?:token|secret|password|passwd|pass|api[-_]?key|apikey|access[-_]?key|private[-_]?key|credential|authorization)[A-Za-z0-9_]*)\b(\s*[=:]\s*)(["'`]?)(?:(Bearer|Basic|Token)\s+)?([^\s"'`,;()<>()\[\]{}]{8,})/gi;

/**
 * Имя ключа, в котором значение — учётные данные. `PASS` только на конце длиннее
 * 4 символов имени: `BYPASS_CACHE=...` не ключ (нет хвоста), `--- PASS: TestFoo`
 * из вывода go test — тоже (статус-слово, 26 ложных хитов за неделю), а
 * `DB_PASS=...` остаётся.
 */
const ASSIGN_KEY_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION|API_?KEY|ACCESS_KEY|PRIVATE_KEY|[A-Za-z0-9_]PASS$)/i;

/**
 * Значение — код или число, не секрет: `maxTokens:Math.min`, `max_tokens: 128000000`.
 * В grep-выводе исходников такие ключи встречаются чаще, чем настоящие токены,
 * и их маскирование ломает чтение кода.
 * shortcut: чисто числовой секрет из 8+ цифр не маскируется.
 */
const CODE_VALUE_RE = /^(?:\d+|[A-Za-z_$][\w$]*(?:\.[\w$]+)+)$/;

/** Дамп окружения/конфига: там секреты сидят в ключах вида FOO_API_TOKEN. */
export const DUMP_CMD_RE = /^\s*(?:env|printenv\b|export\s+-p\b|set\s*\|)|\bgit\s+config\b[^\n]*--list|(?:^|[\s'"/])(?:\.env|\.npmrc|\.pypirc)(?:$|[\s.])/i;
const ENV_LINE_RE = /^(\s*[A-Za-z_][A-Za-z0-9_]{1,60})(\s*[=:]\s*)(["'`]?)(.*?)\3\s*$/;

/**
 * Имена переменных, чьи значения в дампе скрываем всегда. По токенам имени, а не
 * по подстроке: PAT — это personal access token, а PATH — нет.
 */
const ENV_KEY_TOKEN_RE = /^(?:TOKENS?|SECRETS?|PASSWORDS?|PASSWDS?|PASS|KEYS?|APIKEYS?|CREDS?|CREDENTIALS?|AUTH|AUTHORIZATION|PAT|PRIVATE|CERTS?)$/i;

function secretKeyName(key: string): boolean {
	return key.split(/[^A-Za-z0-9]+/).some((t) => ENV_KEY_TOKEN_RE.test(t));
}

/** Префикс уже замаскированного значения — повторно не маскируем. */
const MASK_PREFIX = "[скрыто";

/** Не секреты: переменные оболочки, плейсхолдеры, тестовые значения. */
function isPlaceholder(value: string): boolean {
	const v = value.trim();
	if (/^[$<{([]/.test(v) || />\)?$/.test(v)) return true; // $FOO, ${FOO}, <token>
	if (/^["'`]?x{3,}["'`]?$/i.test(v) || /^y{3,}$/.test(v)) return true; // xxxx / yyyy
	return /^(?:todo|tbd|changeme|change_me|placeholder|sample|dummy|example|examples?\.com|none|null|undefined|redacted|empty|your[-_]?[a-z]*[-_]?(?:here|goes[-_]?here))["'`]?$/i.test(v);
}

/**
 * Вырезает секреты из текста вывода. dump=true (env / git config --list / .env)
 * дополнительно маскирует значения всех переменных с «секретным» именем.
 */
export function redactSecrets(text: string, dump: boolean, allow: RegExp[]): { text: string; hits: string[] } {
	const hits: string[] = [];
	const skip = (value: string) => allow.some((re) => re.test(value));
	let out = text;

	for (const [name, re] of SECRET_SHAPES) {
		out = out.replace(re, (m) => {
			if (skip(m)) return m;
			hits.push(name);
			return `[скрыто:${name}]`;
		});
	}
	out = out.replace(URL_PASSWORD_RE, (m, prefix: string, password: string) => {
		if (skip(password) || isPlaceholder(password)) return m;
		hits.push("url-password");
		return `${prefix}[скрыто:url-password]@`;
	});
	out = out.replace(ASSIGN_RE, (m, key: string, sep: string, quote: string, scheme: string | undefined, value: string) => {
		if (!ASSIGN_KEY_RE.test(key) || skip(value) || isPlaceholder(value) || CODE_VALUE_RE.test(value) || value.startsWith(MASK_PREFIX)) return m;
		if (dump && !secretKeyName(key)) return m; // в дампе — только похожие на учётки имена (PATH/HOME не трогаем)
		hits.push(key.toLowerCase());
		return `${key}${sep}${quote}${scheme ? `${scheme} ` : ""}[скрыто:${key.toLowerCase()}]`;
	});

	if (dump) {
		out = out.split("\n").map((line) => {
			const m = ENV_LINE_RE.exec(line);
			if (!m || !secretKeyName(m[1] ?? "") || skip(m[4] ?? "") || isPlaceholder(m[4] ?? "") || (m[4] ?? "").startsWith(MASK_PREFIX)) return line;
			const key = m[1]!.trim();
			hits.push(key.toLowerCase());
			return `${m[1]}${m[2]}${m[3]}[скрыто:${key.toLowerCase()}]`;
		}).join("\n");
	}

	return { text: out, hits };
}
