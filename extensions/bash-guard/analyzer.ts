import { isOpToken, parseTokens, physicalLines, shellScriptArg, splitOnOps, tokensToStrings, type Token } from "../shell-parse.ts";

type Severity = "high" | "medium";

export type Risk = {
	severity: Severity;
	reasons: string[];
};
function hasFlag(args: string[], flag: string): boolean {
	return args.includes(flag) || args.some((a) => a.startsWith(flag) && flag.length === 2 && a.startsWith("-"));
}

function anyArgStartsWith(args: string[], prefix: string): boolean {
	return args.some((a) => a.startsWith(prefix));
}

/**
 * Кластерный флажок с буквой в ЛЮБОЙ позиции (-r, -rf, -Rf, -fr), а не путь
 * или строка, содержащая «-r». Буква не обязана быть последней: без этого
 * `rm -rf` не давал причину «рекурсивное удаление». Cluster — только короткие
 * флагопакеты (до 4 букв): `-recursive` не считается (это не кластер).
 */
function hasShortFlagWith(args: string[], letters: string): boolean {
	const cluster = /^-[a-zA-Z]{1,4}$/;
	const letter = new RegExp(`[${letters}]`);
	return args.some((a) => cluster.test(a) && letter.test(a));
}

/** Read-only git-подкоманды: не мутируют репозиторий и конфиг. Консервативный список: в сомнении — не read-only. */
function isGitReadonly(sub: string | undefined, subArgs: string[]): boolean {
	if (!sub) return false;
	switch (sub) {
		case "status": case "log": case "diff": case "show": case "describe":
		case "shortlog": case "whatchanged": case "ls-files": case "ls-tree":
		case "rev-parse": case "var": case "help": case "count-objects":
			return true;
		case "reflog":
			return !subArgs.includes("expire");
		case "branch":
			// Только список: нет аргументов или флажки без d/D/m/M/r/R (delete/merge/rename…)
			return subArgs.length === 0 || (subArgs.length > 0 && subArgs.every((a) => a.startsWith("-") && !/[dDmMrR]/.test(a.replace(/^-{1,2}/, ""))));
		case "tag":
			return subArgs.length === 0 || subArgs.includes("-l") || subArgs.includes("--list");
		case "remote":
			return subArgs[0] === "-v" || subArgs[0] === "-V" || subArgs[0] === "show";
		case "stash":
			return subArgs[0] === "list" || subArgs[0] === "show" || subArgs[0] === "status";
		case "config":
			return subArgs.length <= 1 || ["--get", "--list", "--get-regexp", "--get-regexp-all", "get", "list"].includes(subArgs[0]);
		default:
			return false;
	}
}

/**
 * Деструктивные утилиты дисков/томов (Linux: mkfs.*, wipefs, parted, fdisk,
 * gdisk/sgdisk, lsblk, cryptsetup, LVM, zpool; macOS: diskutil, hdiutil, gpt,
 * newfs_*, asr). «*» на конце — префикс имени. Sev по умолчанию «high»;
 * исключение помечено явно.
 */
// Внимание: вторая таблица опасности дисковых утилит — правила HEADLESS_BLOCKED в ./floor.ts
// (жёсткий блок «пола»; семантика разная, правки здесь туда не переносятся автоматически).
const DISK_COMMANDS: Array<{ match: string; reason: string; sev?: Severity }> = [
	{ match: "mkfs*", reason: "mkfs (форматирование файловой системы)" },
	{ match: "newfs_*", reason: "newfs_* (форматирование файловой системы)" },
	{ match: "wipefs", reason: "wipefs (стирание сигнатуры диска)" },
	{ match: "diskutil", reason: "diskutil (команда управления дисками)" },
	{ match: "hdiutil", reason: "hdiutil (команда управления образами дисков)" },
	{ match: "gpt", reason: "gpt (манипуляции с таблицей разделов)" },
	{ match: "asr", reason: "asr (Apple Software Restore; может перезаписать тома)" },
	{ match: "parted", reason: "parted (управление дисками/разделами)" },
	{ match: "fdisk", reason: "fdisk (управление дисками/разделами)" },
	{ match: "gdisk", reason: "gdisk (управление дисками/разделами)" },
	{ match: "sgdisk", reason: "sgdisk (управление дисками/разделами)" },
	{ match: "cryptsetup", reason: "cryptsetup (управление шифрованием дисков)" },
	{ match: "pvcreate", reason: "pvcreate (управление томами LVM)" },
	{ match: "vgcreate", reason: "vgcreate (управление томами LVM)" },
	{ match: "lvcreate", reason: "lvcreate (управление томами LVM)" },
	{ match: "zpool", reason: "zpool (управление пулами ZFS)" },
	// lsblk обычно read-only, но тоже про диски; спрашиваем по требованию.
	{ match: "lsblk", reason: "lsblk (список дисков)", sev: "medium" },
];

/** Слить частичные риски: severity — максимальный, причины — без дубликатов.
 *  Пустой (или только с пустыми причинами) вход — null: «чисто». */
function mergeRisks(parts: Array<Risk | null>): Risk | null {
	const hit = parts.filter((r): r is Risk => !!r && r.reasons.length > 0);
	if (hit.length === 0) return null;
	return {
		severity: hit.some((r) => r.severity === "high") ? "high" : "medium",
		reasons: [...new Set(hit.flatMap((r) => r.reasons))],
	};
}

/** Головы-интерпретаторы и их флаги «скрипт в аргументе». */
const INTERPRETER_SCRIPT_FLAGS: Record<string, string[]> = {
	python: ["-c"],
	python3: ["-c"],
	node: ["-e", "--eval"],
	perl: ["-e"],
	ruby: ["-e"],
};

function analyzeSegment(seg: Token[], depth = 0, strictGit = false, skipRm = false): Risk | null {
	const reasons: string[] = [];
	// Уровень по умолчанию — «medium»; проверки лишь поднимают его до «high».
	let severity: Severity = "medium";
	const high = (reason: string) => {
		severity = "high";
		reasons.push(reason);
	};

	const ops = seg.filter(isOpToken).map((o) => o.op);
	const args = tokensToStrings(seg);
	// Префиксные присваивания окружения (`LC_ALL=C git push …`) — не команда.
	while (args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0])) args.shift();
	if (args.length === 0) return null;

	// Полный путь к бинарю (`/bin/rm`) — та же утилита, что и по имени.
	const cmd = args[0].slice(args[0].lastIndexOf("/") + 1);
	const rest = args.slice(1);

	// Редирекции/конвейеры обрабатываются на всю команду, но часть проверок оставляем и по сегментам.
	if (ops.includes("|") && (args.includes("sh") || args.includes("bash") || args.includes("zsh") || args.includes("fish"))) {
		high("конвейер в шелл (возможное выполнение удалённого кода)");
	}

	// sudo
	if (cmd === "sudo") {
		high("sudo (повышенные привилегии)");
	}

	// Вложенная команда внутри sh -c / bash -lic / zsh -xc / …: разбираем её тоже
	// (глубина ≤ 2). Флаг ищем через общий shellScriptArg: литеральный `-c`
	// пропускал кластеры (`bash -lic "rm -rf x"`) — включённый guard оказывался
	// строже выключенного, у которого тот же разбор уже был в commandSegments.
	if ((cmd === "sh" || cmd === "bash" || cmd === "zsh" || cmd === "dash" || cmd === "fish") && depth < 2) {
		const inner = shellScriptArg(args);
		if (typeof inner === "string" && inner.trim()) {
			const innerRisk = analyzeBashCommand(inner, depth + 1, strictGit, skipRm);
			if (innerRisk) {
				if (innerRisk.severity === "high") severity = "high";
				for (const r of innerRisk.reasons) reasons.push(`${cmd} -c: ${r}`);
			}
		}
	}

	// Код интерпретатора из аргумента — носитель произвольного исполнения, как
	// sh -c, но внутренний текст не shell и не разбирается — спрашиваем как есть.
	// shortcut: скрипты интерпретаторов не анализируются; если ложные запросы
	// накопятся — разбирать python os.system/subprocess через ast.
	const iFlags = INTERPRETER_SCRIPT_FLAGS[cmd];
	if (iFlags && rest.some((a) => typeof a === "string" && iFlags.includes(a))) {
		reasons.push(`${cmd} ${iFlags.join("/")} (выполнение произвольного кода из аргумента)`);
	}

	// rm/rmdir/unlink
	if (!skipRm && (cmd === "rm" || cmd === "rmdir" || cmd === "unlink")) {
		high(`${cmd} (удаление файлов)`);
		if (hasShortFlagWith(rest, "rR") || rest.includes("--recursive")) reasons.push("рекурсивное удаление (-r/-R)");
		if (hasShortFlagWith(rest, "f") || rest.includes("--force")) reasons.push("принудительное удаление (-f)");
	}

	// find -delete
	if (cmd === "find" && rest.includes("-delete")) {
		high("find -delete (массовое удаление)");
	}

	// git-операции: спрашиваем на мутирующие команды; read-only (status/log/diff/…)
	// — без запроса, если не задан --bash-guard-git-strict
	if (cmd === "git") {
		const sub = rest[0];
		const subArgs = rest.slice(1);
		let gitHigh = false;
		const gitReasons: string[] = [];

		if (sub === "rm") {
			gitHigh = true;
			gitReasons.push("git rm (удаляет файлы из дерева и добавляет удаления в индекс)");
		}
		if (sub === "clean" && (hasShortFlagWith(subArgs, "f") || subArgs.includes("--force") || hasShortFlagWith(subArgs, "dx"))) {
			gitHigh = true;
			gitReasons.push("git clean (может удалить неотслеживаемые файлы)");
		}
		if (sub === "reset" && subArgs.includes("--hard")) {
			gitHigh = true;
			gitReasons.push("git reset --hard (сбрасывает изменения)");
		}
		if ((sub === "checkout" || sub === "restore") && (subArgs.includes(".") || subArgs.includes("--") || subArgs.includes("--source"))) {
			gitReasons.push("git checkout/restore (может перезаписать рабочее дерево)");
		}
		if (sub === "push" && (subArgs.includes("--force") || subArgs.includes("--force-with-lease") || hasShortFlagWith(subArgs, "f"))) {
			gitHigh = true;
			gitReasons.push("git push --force (переписывает историю на удалённом)");
		}
		if (sub === "reflog" && subArgs.includes("expire")) {
			gitHigh = true;
			gitReasons.push("git reflog expire (может удалить историю восстановления)");
		}
		if (sub === "gc" && subArgs.some((a) => a.startsWith("--prune"))) {
			gitHigh = true;
			gitReasons.push("git gc --prune (может безвозвратно удалить объекты)");
		}

		if (!gitHigh && !strictGit && isGitReadonly(sub, subArgs)) {
			// чистый read-only git — без запроса
		} else {
			if (gitReasons.length === 0) gitReasons.push(sub ? `git ${sub} (git-команда)` : "git (git-команда)");
			reasons.push(...gitReasons);
			if (gitHigh) severity = "high";
		}
	}

	// truncate
	if (cmd === "truncate") {
		reasons.push("truncate (изменение размера на месте, может стереть содержимое)");
	}

	// dd of=
	if (cmd === "dd" && (anyArgStartsWith(rest, "of=") || rest.includes("of"))) {
		high("dd с файлом/устройством вывода (может перезаписать данные)");
	}

	// Управление дисками/томами — по таблице DISK_COMMANDS
	const disk = DISK_COMMANDS.find((r) => (r.match.endsWith("*") ? cmd.startsWith(r.match.slice(0, -1)) : cmd === r.match));
	if (disk) {
		if (disk.sev === "high" || disk.sev === undefined) severity = "high";
		reasons.push(disk.reason);
		if (cmd === "diskutil" && (rest.includes("eraseDisk") || rest.includes("eraseVolume"))) {
			reasons.push("diskutil erase (разрушительная операция с диском)");
		}
	}

	// chmod/chown рекурсивные
	if (cmd === "chmod" && (rest.includes("-R") || rest.includes("--recursive"))) {
		reasons.push("chmod -R (рекурсивное изменение прав)");
	}
	if (cmd === "chown" && (rest.includes("-R") || rest.includes("--recursive"))) {
		reasons.push("chown -R (рекурсивное изменение владельцев)");
	}

	// mv/cp с перезаписью
	if (cmd === "mv" && (rest.includes("-f") || rest.includes("--force"))) {
		reasons.push("mv --force/-f (может перезаписать файлы)");
	}
	if (cmd === "cp" && (rest.includes("-f") || rest.includes("--force"))) {
		reasons.push("cp --force/-f (может перезаписать файлы)");
	}

	// sed/perl in-place
	if (cmd === "sed" && (hasFlag(rest, "-i") || rest.includes("--in-place"))) {
		reasons.push("sed -i (изменение файла на месте)");
	}
	if (cmd === "perl" && (rest.includes("-pi") || (rest.includes("-p") && rest.includes("-i")))) {
		reasons.push("perl -pi/-i (изменение файла на месте)");
	}

	// kill/shutdown/systemctl
	if (cmd === "kill" || cmd === "pkill" || cmd === "killall") {
		reasons.push(`${cmd} (завершение процессов)`);
		if (rest.includes("-9")) high("SIGKILL (-9)");
	}
	if (cmd === "shutdown" || cmd === "reboot") {
		high(`${cmd} (операции электропитания системы)`);
	}
	if (cmd === "systemctl" && (rest.includes("stop") || rest.includes("disable"))) {
		reasons.push("systemctl stop/disable (остановка сервисов)");
	}

	// Паттерны удалённого выполнения
	if ((cmd === "curl" || cmd === "wget") && ops.includes("|")) {
		high("конвейер curl/wget (возможное выполнение удалённого кода)");
	}

	// Удаления в инфраструктуре
	if (cmd === "kubectl" && rest[0] === "delete") {
		high("kubectl delete (удаление ресурсов)");
	}
	if (cmd === "terraform" && rest[0] === "destroy") {
		high("terraform destroy (снос инфраструктуры)");
	}
	if (cmd === "aws" && rest[0] === "s3" && rest[1] === "rm" && rest.includes("--recursive")) {
		high("aws s3 rm --recursive (массовое удаление)");
	}
	if (cmd === "gcloud" && rest.includes("delete")) {
		high("gcloud delete (удаление ресурсов)");
	}

	if (reasons.length === 0) return null;
	return { severity, reasons };
}

export function analyzeBashCommand(command: string, depth = 0, strictGit = false, skipRm = false): Risk | null {
	// Каждую строку разбираем отдельно: shell-quote теряет переносы строк, и без этого
	// опасная команда, «спрятанная» за безобидной первой строкой (echo 1\nrm -rf /),
	// ушла бы незамеченной.
	// physicalLines, а не split("\n"): перевод строки внутри кавычек
	// (`awk 'BEGIN\n{print}'`) — часть команды, а не новая команда.
	const lines = physicalLines(command);
	return mergeRisks(lines.map((l) => analyzeLine(l, depth, strictGit, skipRm)));
}

function analyzeLine(line: string, depth: number, strictGit: boolean, skipRm: boolean): Risk | null {
	let tokens: Token[];
	try {
		tokens = parseTokens(line);
	} catch {
		// Запасной вариант: если разобрать не удалось, считаем команду подозрительной
		return { severity: "medium", reasons: ["разобрать shell-команду не удалось (безопасный анализ невозможен)"] };
	}

	const reasons: string[] = [];

	// Проверки операторов на всю команду (уровень «medium»; высокий дают сегменты ниже)
	const ops = tokens.filter(isOpToken).map((t) => t.op);
	if (ops.some((op) => op === ">" || op === ">>" || op === "2>" || op === "2>>")) {
		reasons.push("редирекция вывода (может перезаписать файлы)");
	}
	if (ops.includes("<")) {
		reasons.push("редирекция ввода (подозрительно)");
	}
	if (ops.includes("|")) {
		reasons.push("оператор конвейера (составная команда)");
	}

	// Сегменты (разбивка по &&, ||, ;)
	const segments = splitOnOps(tokens, ["&&", "||", ";"]);
	return mergeRisks([
		{ severity: "medium", reasons },
		...segments.map((seg) => analyzeSegment(seg, depth, strictGit, skipRm)),
	]);
}
