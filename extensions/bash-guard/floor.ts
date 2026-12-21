import { commandSegments, headUtility, physicalLines } from "../shell-parse.ts";

// Паттерны жёсткого блока для режима субагента (без UI). Критерий: по умолчанию
// необратимо И маловероятно, что это осознанный шаг в автоматическом контексте.
// Меньше ложных срабатываний важнее широкого покрытия — остальное в главной
// сессии закрывает интерактивный запрос. `sessionOnly: true` — действует только
// в сессиях, а не в «поле» автономного режима главной сессии.
// Аргументы `sh/bash/zsh -c "…"` разворачиваем в отдельные варианты: якорные
// паттерны пола (sudo/shutdown) ловят `bash -c "sudo …"`, но не слово sudo
// внутри аргументов grep или кавычек безобидных команд.
/** Правила «пола». `head` — утилита-голова сегмента; без неё правило по строке. */
export type FloorRule = {
	pattern: RegExp;
	reason: string;
	sessionOnly?: boolean;
	rmOnly?: boolean;
	/** Утилита-голова (строка — точное имя, RegExp — префикс). Без неё правило матчится по строке. */
	head?: Array<string | RegExp>;
};

/**
 * Обёртки, за которыми прячется настоящая команда: `sudo rm -rf /`,
 * `env FOO=1 rm …`, `command rm …`. Флаги и `VAR=` между ними пропускаются.
 */
const WRAPPERS = new Set(["sudo", "env", "command", "time", "nohup", "nice", "stdbuf", "doas"]);

/**
 * Позиции команды в сегменте: сама голова и каждая обёртка на пути к ней.
 * `FOO=1 sudo rm -rf /` → [{sudo,"sudo rm -rf /"}, {rm,"rm -rf /"}] — чтобы
 * правило sudo сработало и не мешало правилу rm.
 *
 * Ведущие `VAR=` и путь головы из текста позиции вырезаются: правила «пола»
 * заякорены (`^rm\b`, `^find\b`), и с префиксом `FOO=1 rm -rf /`, `LC_ALL=C rm -rf
 * ./x` или `/bin/rm -rf /` проходили мимо. Аргументы головы (`dd if=… of=…`) при
 * этом остаются на месте — отрезаются только токены до неё.
 */
function headIndex(argv: string[], from: number): number {
	for (let i = from; i < argv.length; i++) if (argv[i] && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i])) return i;
	return -1;
}

function segmentPositions(argv: string[]): Array<{ head: string; text: string }> {
	const out: Array<{ head: string; text: string }> = [];
	let i = 0;
	for (;;) {
		const k = headIndex(argv, i);
		if (k < 0) return out;
		const head = headUtility(argv.slice(k));
		if (!head) return out;
		out.push({ head, text: [head, ...argv.slice(k + 1)].join(" ") });
		if (!WRAPPERS.has(head)) return out;
		let j = i + 1;
		while (j < argv.length && (argv[j].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[j]))) j++;
		if (j <= i) return out;
		i = j;
	}
}

/**
 * Первое сработавшее правило «пола». Матчинг по разобранным сегментам, а не по
 * сырой строке: `echo "rm -rf /"` — это echo, а не rm; `bash -c "rm -rf /"` —
 * это rm (сегмент развёрнут).
 */
/**
 * Обёртки, у которых команда-аргумент лежит внутри argv, а не после флага с
 * скриптом: `docker run -v /:/host chroot /host rm -rf /`, `find . -exec rm -rf
 * {} ;`, `xargs rm -rf`. Для них дополнительно разбираем хвосты argv — иначе
 * «пол» не увидит удаление внутри контейнера (а старый матчинг по сырой строке
 * видел). Ложных срабатываний это не добавляет: кандидат всё равно должен
 * угадать голову правила и пройти его паттерн.
 */
const CARRIERS = new Set(["docker", "podman", "nerdctl", "kubectl", "chroot", "nsenter", "ssh", "su", "find", "xargs", "parallel", "watch", "timeout"]);

/* «выполняющие» головы: всё после них — команда; и токены, после которых
 * команда начинается (`--`, `-exec`, вложенный shell). Без этого фильтра
 * `find . -name rm -print` давал бы кандидата «rm». */
const PURE_EXECUTORS = new Set(["xargs", "parallel", "watch", "timeout", "time"]);
const INTRODUCERS = new Set(["--", "-c", "-exec", "-execdir", "chroot", "nsenter", "sh", "bash", "zsh", "dash", "fish", "su", "sudo", "doas", "env", "exec", "run"]);

function carrierPositions(argv: string[], heads: Set<string>): Array<{ head: string; text: string }> {
	const out: Array<{ head: string; text: string }> = [];
	for (let j = 1; j < argv.length; j++) {
		const tok = argv[j];
		if (!tok || tok.startsWith("-") || tok.includes(" ") || tok.includes("/")) continue;
		if (!heads.has(tok)) continue;
		const introduced = argv.slice(0, j).some((t) => INTRODUCERS.has(t));
		if (!introduced && !PURE_EXECUTORS.has(argv[0])) continue;
		out.push({ head: tok, text: argv.slice(j).join(" ") });
	}
	return out;
}

export function floorMatch(command: string, rules: FloorRule[]): FloorRule | null {
	const segments = commandSegments(command, 2, true);
	const heads = new Set<string>();
	for (const rule of rules) for (const h of rule.head ?? []) if (typeof h === "string") heads.add(h);
	const positions = segments.flatMap(segmentPositions);
	segments.forEach((argv) => {
		const head = segmentPositions(argv)[0]?.head;
		if (head && CARRIERS.has(head)) positions.push(...carrierPositions(argv, heads));
	});
	const lines = physicalLines(command);
	for (const rule of rules) {
		if (!rule.head) {
			if (lines.some((l) => rule.pattern.test(l))) return rule;
			continue;
		}
		for (const pos of positions) {
			if (rule.head.some((h) => (typeof h === "string" ? h === pos.head : h.test(pos.head))) && rule.pattern.test(pos.text)) {
				return rule;
			}
		}
	}
	return null;
}

export const HEADLESS_BLOCKED: FloorRule[] = [
	// Рекурсивное удаление (rmOnly — снимается /bash-guard:rm в главной сессии)
	{ head: ["rm"], pattern: /^rm\b[^#\n]*\s-(?:[a-zA-Z]*[rR]|-\brecursive\b)/, reason: "рекурсивное удаление (rm -r / -rf / -Rf)", rmOnly: true },
	{ head: ["find"], pattern: /^find\b[^#]*\s-delete\b/, reason: "рекурсивное удаление через find -delete", rmOnly: true },
	// Рекурсивные права/владелец на корень или домашнюю: восстановление возможно
	// только по бэкапу, поэтому тоже пол.
	{
		head: ["chmod", "chown"],
		pattern: /^(?:chmod|chown)\b[^#]*\s-(?:[a-zA-Z]*R\b|--recursive)\b[^#]*\s(?:\/|~|\$HOME)(?:\s|\/\*|$)/,
		reason: "рекурсивная смена прав/владельца для / или домашней директории",
	},
	// Повышение привилегиями (head уже учитывает env-префиксы и обёртки)
	{ head: ["sudo", "doas"], pattern: /^(?:sudo|doas)\b/, reason: "повышенные привилегии (sudo)" },
	// Удалённое выполнение кода через pipe-to-shell (правило по строке: конвейер
	// — не сегмент)
	{ pattern: /\b(curl|wget)\b[^#\n]*\|\s*(ba?sh|zsh|fish|dash|sh)\b/, reason: "конвейер в шелл (удалённое выполнение кода)" },
	// Форк-бомба: `f() { f | f & }; f`
	{ pattern: /^[^(){}=]*\(\)\s*\{[^}]*\|[^}]*&[^}]*\}/, reason: "форк-бомба (рекурсивный фоновый процесс)" },
	// Разрушение дисков/файловых систем
	// Внимание: вторая таблица опасности дисковых утилит — DISK_COMMANDS в ./analyzer.ts
	// (интерактивный анализ; семантика разная, правки здесь туда не переносятся автоматически).
	// /.+/ означает «достаточно головы»: утилита опасна в любомInvocation.
	{ head: [/^mkfs/, /^newfs_/], pattern: /.+/, reason: "форматирование файловой системы (mkfs/newfs)" },
	{ head: ["wipefs"], pattern: /^wipefs\b/, reason: "стирание сигнатуры диска" },
	{ head: ["diskutil"], pattern: /^diskutil\s+(erase|zeroDisk|secureErase|reformat)/i, reason: "разрушительная операция с диском (diskutil)" },
	{ head: ["dd"], pattern: /^dd\b[^#\n]*\bof=\/dev\//, reason: "запись сырым образом в диск (dd of=/dev/...)" },
	{ head: ["parted", "fdisk", "gdisk", "sgdisk"], pattern: /.+/, reason: "управление таблицей разделов" },
	{ head: ["cryptsetup"], pattern: /^cryptsetup\b/, reason: "управление шифрованием дисков" },
	{ head: ["zpool"], pattern: /^zpool\b/, reason: "управление пулами ZFS" },
	// Электропитание системы
	{ head: ["shutdown", "reboot", "halt", "poweroff"], pattern: /.+/, reason: "операции электропитания системы" },
	// Снос инфраструктуры
	{ head: ["terraform"], pattern: /^terraform\s+destroy\b/, reason: "снос инфраструктуры (terraform destroy)" },
	{ head: ["kubectl"], pattern: /^kubectl\s+delete\b/, reason: "удаление ресурсов Kubernetes" },
	{ head: ["aws"], pattern: /^aws\s+s3\s+rm\b[^#\n]*--recursive/, reason: "массовое удаление в S3 (aws s3 rm --recursive)" },
	// Разрушительные git-операции
	{ head: ["git"], pattern: /^git\s+commit\b/, reason: "git commit (коммиты — операция главной сессии)", sessionOnly: true },
	{ head: ["git"], pattern: /^git\s+pull\b/, reason: "git pull (pull — операция главной сессии)", sessionOnly: true },
	{ head: ["git"], pattern: /^git\s+push\b/, reason: "git push (push — операция главной сессии)", sessionOnly: true },
	{ head: ["git"], pattern: /^git\s+reset\b[^#\n]*--hard\b/, reason: "сброс всех несохранённых изменений (git reset --hard)" },
	{ head: ["git"], pattern: /^git\s+clean\b[^#\n]*-[a-zA-Z]*f/, reason: "удаление неотслеживаемых файлов (git clean -f)" },
	{ head: ["git"], pattern: /^git\s+reflog\s+expire\b/, reason: "истечение reflog (удаление истории восстановления)" },
	{ head: ["git"], pattern: /^git\s+gc\b[^#\n]*--prune\b/, reason: "очистка недостижимых объектов (git gc --prune)" },
];

// Подмножество HEADLESS_BLOCKED, работающее как «пол» жёсткого блока, когда
// bash-guard отключён в интерактивной (главной) сессии. Пользователь явно
// выбирает автономию, поэтому рутинные git-операции (commit/pull/push)
// разрешены; блокируются только по-настоящему катастрофические/необратимые
// паттерны. Помечены явно (sessionOnly), а не матчингом source регулярных
// выражений — изменение формулировок больше не ломает «пол» молча.
export const MAIN_DISABLED_BLOCKED: FloorRule[] = HEADLESS_BLOCKED.filter(
	(r) => !r.sessionOnly,
);
