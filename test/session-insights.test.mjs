/**
 * Смоук-тесты для skill session-insights (python-скрипты на fixture-сессиях).
 * Run: node test/session-insights.test.mjs
 *
 * Python обязателен: без python3 файл печатает skip и выходит 0 (как в smoke.test.mjs
 * с bubblewrap), чтобы ci оставалась зелёной на раннерах без python3.
 */
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(here, "..", "skills", "session-insights", "scripts");

const results = [];
async function check(name, fn) {
	try {
		await fn();
		results.push(`ok   ${name}`);
	} catch (e) {
		results.push(`FAIL ${name}: ${e?.message ?? e}`);
	}
}
function assert(cond, msg) {
	if (!cond) throw new Error(msg || "assert failed");
}

const py = spawnSync("python3", ["-c", "import sys"], { encoding: "utf8" });
if (py.status !== 0) {
	console.log("SKIP session-insights: python3 не найден");
	process.exit(0);
}

// ── fixtures ──

const tmp = mkdtempSync(join(tmpdir(), "si-test-"));
const root = join(tmp, "sessions");
const dir = join(root, "--fixtures-proj--");
mkdirSync(dir, { recursive: true });

const SESSION_CWD = "/fixtures/proj";
const LOG_LINE = 'ERROR: connection to database server failed, too many connections for role whcups_openapi_owner (sqlstate 53300) at 2026-11-20T10:00:00Z host=pc-tq12.oha.mcs.mail.ru';
const RULE_LINE = 'не пиши откаты в git history, делай revert commit';
const FACT_LINE = 'деплой рпд идёт в под gitlab-runner-sima-01 в namespace ci-sima';

// Даты фикстуры привязаны к текущей дате. Окна в скриптах считаются от «сейчас»,
// и абсолютные даты протухали бы вместе с календарём: через месяц после написания
// 30-дневное окно probe и surface начало откусывать фикстуры, тесты падали без
// изменения кода. Сдвиг кратен суткам, поэтому время в сутках (10:00Z) сохраняется:
// «2026-11-01» фикстуры всегда лежит 28 дней назад, «2026-11-30» — позавчера: запас до 30-дневного окна.
const DAY_MS = 86_400_000;
const FIX0_UTC = Date.UTC(2026, 10, 1);
const TODAY_UTC = Date.now() - (Date.now() % DAY_MS);
const FIX_SHIFT = TODAY_UTC - 28 * DAY_MS - FIX0_UTC;
const iso = (s) => new Date(Date.parse(s) + FIX_SHIFT).toISOString();
// дата-разделитель для --started-since в той же сдвинутой шкале
const isoDay = (s) => iso(`${s}T00:00:00.000Z`).slice(0, 10);

function sessionFile(name, opts = {}) {
	const id = opts.id ?? name;
	const ts = opts.ts ?? iso("2026-11-20T10:00:00.000Z");
	const ms = Date.parse(ts);
	const records = [{ type: "session", id, cwd: opts.cwd ?? SESSION_CWD, timestamp: ts }];
	let seq = 0;
	let lastId = "c-none";
	const user = (text, at) => records.push({
		type: "message",
		message: { role: "user", timestamp: ms + at, content: [{ type: "text", text }] },
	});
	const assistant = (at, usage) => {
		// id вызова помечается и живёт до tool_result: в реальном jsonl toolCallId
		// результата совпадает с id вызова, и tools.py сводит их по этому id
		if (usage.call) lastId = `c${seq}`;
		records.push({
			type: "message",
			message: {
				role: "assistant", timestamp: ms + at, model: "test-model", provider: "test",
				usage: { input: usage.in, output: usage.out, totalTokens: usage.in + usage.out, cost: { total: usage.cost ?? 0 } },
				content: [{ type: "text", text: "done" }, ...(usage.call ? [{ type: "toolCall", id: lastId, name: usage.call.name, arguments: usage.call.args }] : [])],
			},
		});
	};
	const toolResult = (at, name2, isError, text) => records.push({
		type: "message",
		message: {
			role: "toolResult", toolCallId: lastId, toolName: name2, isError,
			timestamp: ms + at, content: [{ type: "text", text }],
		},
	});

	// три подряд одинаковых ошибки edit с разными id — должны свернуться в одну сигнатуру
	if (opts.editErrors) {
		for (let i = 0; i < opts.editErrors; i++) {
			assistant(1000 + i * 4000, { in: 100, out: 20, call: { name: "edit", args: { path: "/a/b/c.py" } } });
			seq++;
			toolResult(1000 + i * 4000 + 500, "edit", true,
				`Could not find edits[${i}] in /fixtures/proj/a/b/c.py, hash 0f1a2b3c4d5e6f70 seq ${1000 + i}`);
		}
	}
	if (opts.bashErrors) {
		assistant(9000, { in: 100, out: 20, call: { name: "bash", args: { command: "kubectl logs pod" } } });
		seq++;
		toolResult(9500, "bash", true, "Error: pod gitlab-runner-sima-01 not found (attempt 1)");
	}
	if (opts.readWhole) {
		assistant(9300, { in: 100, out: 20, call: { name: "read", args: { path: opts.readWhole } } });
		seq++;
	}
	if (opts.guardErrors) {
		assistant(9700, { in: 100, out: 20, call: { name: "edit", args: { path: "/fixtures/proj/a/b/c.py" } } });
		seq++;
		// сигнатура guard'а: текст перекликается с правилом в фикстуре AGENTS.md
		toolResult(9800, "edit", true,
			`edit-fresh: /fixtures/proj/a/b/c.py изменился после read — перечитывай файл перед edit (occurrence ${opts.guardErrors})`);
	}
	if (opts.skill) user(`<skill name="demo" location="/s/SKILL.md">\n${opts.skill}\n</skill>\n\nсделай отчет по часам`, 600);
	if (opts.skillRead) {
		assistant(9100, { in: 50, out: 5, call: { name: "read", args: { path: `${opts.skillRead}/SKILL.md` } } });
		seq++;
	}
	if (opts.extraTool) {
		assistant(9400, { in: 40, out: 5, call: { name: opts.extraTool, args: { path: "child.txt" } } });
		seq++;
		toolResult(9450, opts.extraTool, false, "готово");
	}
	if (opts.automation) user("You are an extractor for the observation memory. Fold the oldest rows.", 50);
	if (opts.rule) for (let i = 0; i < opts.rule; i++) user(RULE_LINE + (i ? "" : ""), 100 + i * 10000);
	if (opts.fact) user(FACT_LINE, 200);
	if (opts.log) user(`вывод из пода:\n${LOG_LINE}`, 300);
	if (opts.corrections) {
		user("нет, ты делаешь не то — перечитай файл", 400);
		user("я же просил не трогать migrations", 500);
	}
	assistant(20000, { in: opts.tokens ?? 5000, out: 500 });
	const where = opts.sub ? join(dir, opts.sub) : dir;
	mkdirSync(where, { recursive: true });
	writeFileSync(join(where, `${name}_${id}.jsonl`), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

// 12 сессий: выборка достаточно большая для representative
for (let i = 0; i < 12; i++) {
	sessionFile(`s${String(i).padStart(2, "0")}`, {
		id: `0000000${i}-0000-0000-0000-00000000000${i}`,
		ts: iso(`2026-11-${String(1 + (i % 20)).padStart(2, "0")}T10:00:00.000Z`),
		tokens: 1000 * (i + 1),
		rule: i % 3 === 0 ? 2 : 1,
		log: i % 2 === 0,
		fact: i % 4 === 0,
		editErrors: i % 4 === 0 ? 3 : 0,
		bashErrors: i % 3 === 0,
		guardErrors: i % 6 === 0 ? i : 0,
		corrections: i % 5 === 0,
		skill: i % 6 === 0 ? "обязательные поля задачи: " + "x".repeat(300) : null,
		skillRead: i === 0 ? "/x/wherever/demo-skill" : null,
		readWhole: "/fixtures/proj/src/main.go",
	});
}

// 13-я сессия — автоматический прогон (OM-экстрактор): по умолчанию он обязан
// не попасть ни в один дайджест, а с --all обязаны стать 13
// ребёнок лежит на уровень глубже — это subagent-путь, в общий дайджест он
// попадать не обязан, а с --with-subagents обязан стать в отдельную таблицу
sessionFile("s98-child", {
	id: "00000098-0000-0000-0000-000000000098",
	ts: iso("2026-11-20T11:00:00.000Z"),
	tokens: 400,
	sub: "child",
	extraTool: "childtool", 
});

sessionFile("s99-auto", {
	id: "00000099-0000-0000-0000-000000000099",
	ts: iso("2026-11-12T10:00:00.000Z"),
	tokens: 500,
	automation: true,
	rule: 1,
});

const env = { ...process.env, SESSION_INSIGHTS_ROOT: root, SESSION_INSIGHTS_LEDGER: join(tmp, "ledger.md") };
function run(script, args) {
	return execFileSync("python3", [join(SCRIPTS, script), ...args], { encoding: "utf8", env, maxBuffer: 32e6 });
}

// ── sessions.py ──

await check("sessions: error_signature сворачивает id/seq/hex в одну сигнатуру", () => {
	const out = execFileSync("python3", ["-c", `
import sys; sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import sessions as S
a = S.error_signature("Could not find edits[0] in /a/b/c.py, hash 0f1a2b3c4d5e6f70 seq 1000")
b = S.error_signature("Could not find edits[1] in /a/b/c.py, hash 9f8e7d6c5b4a3210 seq 1001")
print(a == b, len(a) <= 120)
`], { encoding: "utf8", env });
	assert(out.trim() === "True True", out.trim());
});

await check("sessions: имплицитные поправки (repeat / echo / rework)", () => {
	const r = spawnSync("python3", ["-c", `
import sys, json, pathlib, os
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import sessions as S
base = 1764000000000
d = pathlib.Path(os.environ["SI_TMP"]); d.mkdir(exist_ok=True)
REQ = "сделай отчет по часам за текущую неделю и выведи сводную ведомость"
ASST = "я собрал все часы по задачам и приложил сводную таблицу с колонками и итогами по проектам и подрядчикам"
ECHO = "зачем ты приложил сводную таблицу с колонками и итогами по проектам, в задаче этого не было"
recs = [{"type": "session", "id": "imp-1", "cwd": "/fixtures/proj",
         "timestamp": "2026-11-24T10:00:00.000Z"}]
def user(off, text):
    recs.append({"type": "message", "message": {"role": "user",
        "timestamp": base + off, "content": [{"type": "text", "text": text}]}})
def asst(off, text, call=None):
    content = [{"type": "text", "text": text}]
    if call:
        content.append({"type": "toolCall", "id": "c1", "name": "bash", "arguments": call})
    recs.append({"type": "message", "message": {"role": "assistant",
        "timestamp": base + off, "content": content, "usage": {"input": 10, "output": 5}}})
user(0, REQ)
asst(5000, ASST, {"command": "ls -la"})            # агент работает
user(8000, REQ)                                    # повтор просьбы -> repeat
asst(9000, ASST, {"command": "ls -la"})            # тот же вызов после реплики -> rework
user(12000, ECHO)                                  # цитата ответа -> echo
(d / "imp.jsonl").write_text("\\n".join(json.dumps(r) for r in recs) + "\\n")
s = S.summarize_session(d / "imp.jsonl")
print(sorted(k for k, _ in s.implicit_corrections), len(s.corrections))
`], { encoding: "utf8", env: { ...env, SI_TMP: join(tmp, "imp") } });
	assert(r.status === 0, "python: " + r.stderr);
	return r.stdout;
	// на строку-цитату попадает ещё и явный маркер («зачем ты …») — отсюда 1
	assert(r.stdout.trim() === "['echo', 'repeat', 'rework'] 1", r.stdout.trim());
});

await check("sessions: подталкивание («продолжай», «готово») поправкой не считается", () => {
	const out = execFileSync("python3", ["-c", `
import sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import sessions as S
print(S.is_nudge("продолжай"), S.is_nudge("ok"),
      S.is_nudge("продолжай разбирать миграции, они сломались на третьей"))
`], { encoding: "utf8", env });
	assert(out.trim() === "True True False", out.trim());
});

// ── insights.py ──

let digest;
await check("insights: json собирается и cost=0 => сортировка по токенам", () => {
	digest = JSON.parse(run("insights.py", ["--since", "60d", "--json"]));
	assert(digest.totals.sessions === 12, `sessions=${digest.totals.sessions}`);
	assert(digest.totals.cost_is_proxy === true, "cost_is_proxy должен быть true при cost=0");
	assert(digest.sort === "tokens", `sort=${digest.sort}`);
	assert(digest.totals.representative === true, "12 сессий = representative");
	const toks = digest.sessions_top.map((r) => r.tokens);
	assert(toks.every((v, i) => i === 0 || toks[i - 1] >= v), "sessions_top не по убыванию токенов");
});

await check("insights: императивная строка попадает в rule, лог — в noise", () => {
	const rule = digest.signals.rule.map((r) => r.line).join("\n");
	const noise = digest.signals.noise.map((r) => r.line).join("\n");
	assert(rule.includes("git history"), `rule: ${rule}`);
	assert(noise.includes("too many connections"), `noise: ${noise}`);
	assert(!noise.includes("git history"), "правило не должно попадать в noise");
});

await check("insights: позиция первого расхождения и давление контекста", () => {
	const fd = digest.first_divergence;
	// ошибки заложены в 6 сессиях из 12 (edit в трёх, bash в четырёх, одна совпадает);
	// часть из них — в первых 20% хода, часть в середине
	assert(fd.sessions_with_error === 6, JSON.stringify(fd));
	assert(fd.early >= 1 && fd.median_first_error_pos > 0
		&& fd.median_first_error_pos < 1, JSON.stringify(fd));
	const cp = digest.context_pressure;
	assert(cp.turns > 0 && cp.median_ctx > 0 && cp.max_ctx >= cp.median_ctx, JSON.stringify(cp));
	// «съел бюджет» — последний ход с длинным ответом и без tool call; в фикстурах
	// финальный ход короткий (500 токенов), поэтому ноль
	assert(cp.budget_burn_sessions === 0, JSON.stringify(cp));
	const md = run("insights.py", ["--since", "60d"]);
	assert(md.includes("## Давление контекста"), "нет секции давления контекста");
	assert(md.includes("## Первое расхождение"), "нет секции первого расхождения");
});

await check("insights: переоткрытие файла в нескольких сессиях поднят в re_read", () => {
	const rr = digest.re_read;
	const one = rr.find((r) => r.path === "/fixtures/proj/src/main.go");
	assert(one && one.sessions === 12 && one.reads === 12, JSON.stringify(rr));
	// SKILL.md в раздел не попадает (его учитывает surface)
	assert(!rr.some((r) => r.path.endsWith("SKILL.md")), JSON.stringify(rr));
	const thin = JSON.parse(run("insights.py", ["--since", "60d", "--min-reread", "13", "--json"]));
	assert(thin.re_read.length === 0, JSON.stringify(thin.re_read));
	const md = run("insights.py", ["--since", "60d"]);
	assert(md.includes("## Переоткрытие"), "нет секции переоткрытия");
});

await check("insights: токен проекта поднят в project_tokens", () => {
	const toks = digest.project_tokens.map((r) => r.token);
	assert(toks.includes("whcups_openapi_owner"), `project_tokens: ${toks.join(",")}`);
});

await check("insights: три ошибки edit свёрнуты в одну сигнатуру", () => {
	const sigs = digest.tool_errors.signatures.edit ?? [];
	const sig = sigs.find((r) => r.sig.includes("Could not find edits"));
	assert(sig, `нет свёрнутой сигнатуры oldText: ${JSON.stringify(sigs)}`);
	assert(sig.count === 9, `count=${sig.count}`);
});

await check("insights: поправки пользователя посчитаны", () => {
	assert(digest.totals.corrections >= 6, `corrections=${digest.totals.corrections}`);
	assert(digest.corrections.some((c) => c.line.includes("migrations")), JSON.stringify(digest.corrections));
});

await check("insights: тело скилла из /slash не считается фактом и считается отдельно", () => {
	assert(digest.totals.skill_injections === 2, `injections=${digest.totals.skill_injections}`);
	const inj = digest.skill_injections.find((r) => r.skill === "demo");
	assert(inj && inj.chars >= 300, JSON.stringify(digest.skill_injections));
	const facts = digest.signals.fact.map((r) => r.line).join("\n");
	assert(!facts.includes("обязательные поля задачи"), "тело скилла попало в факты проекта");
	// остаток сообщения после </skill> — настоящий текст пользователя, он учитывается
	const md = run("insights.py", ["--since", "60d"]);
	assert(md.includes("Инжекты тел скиллов"), "нет секции инжектов");
});

await check("insights: markdown рендерится без падений", () => {
	const md = run("insights.py", ["--since", "60d"]);
	assert(md.includes("## Ошибки инструментов"), "нет секции ошибок");
	assert(md.includes("## Шум"), "нет секции шума");
	assert(md.includes("сортировка: tokens"), "нет пометки о сортировке");
});

await check("insights: --cwd фильтрует, пустая выборка => exit 1", () => {
	const filtered = JSON.parse(run("insights.py", ["--since", "60d", "--cwd", "fixtures", "--json"]));
	assert(filtered.totals.sessions === 12, `sessions=${filtered.totals.sessions}`);
	const r = spawnSync("python3", [join(SCRIPTS, "insights.py"), "--since", "60d", "--cwd", "нет-такого"],
		{ encoding: "utf8", env });
	assert(r.status === 1, `exit=${r.status}`);
});

// ── probe.py ──

await check("probe: форма кандидата проигрывается по истории (bash и text)", () => {
	const bash = JSON.parse(run("probe.py", ["--kind", "bash", "--pattern", "kubectl", "--json"]));
	assert(bash.sessions === 12 && bash.hits === 4 && bash.sessions_with_hits === 4,
		JSON.stringify(bash));
	assert(bash.samples[0].value.includes("kubectl logs pod"), JSON.stringify(bash.samples));
	const text = JSON.parse(run("probe.py", ["--kind", "text",
		"--pattern", "Could not find edits", "--json"]));
	assert(text.hits === 9, `hits=${text.hits}`);
	assert(text.projected_per_30d > 0, "проекция на 30 дней не посчитана");
	const zero = JSON.parse(run("probe.py", ["--kind", "bash",
		"--pattern", "нет-такой-команды", "--json"]));
	assert(zero.hits === 0 && zero.samples.length === 0, JSON.stringify(zero));
	const bad = spawnSync("python3", [join(SCRIPTS, "probe.py"), "--pattern", "("],
		{ encoding: "utf8", env });
	assert(bad.status === 2 && bad.stderr.includes("regex"), bad.stderr);
});

// ── surface.py ──

// Фикстура agent-директории: surface не должен зависеть от реально
// установленных скиллов (на CI-раннере ~/.pi/agent пуст).
const agentDir = join(tmp, "agent");
mkdirSync(join(agentDir, "skills", "demo-skill"), { recursive: true });
writeFileSync(join(agentDir, "AGENTS.md"), "# Правила\n\n- перечитывай файл перед edit\n");
writeFileSync(join(agentDir, "skills", "demo-skill", "SKILL.md"),
	"---\nname: demo-skill\ndescription: >-\n  Короткое описание в первую строку не влезает,\n  поэтому оно написано блоком с переносами.\n---\n\n# Тело скилла\n\naaa\n");
// без description pi скилл не грузит; disable-model-invocation — не в промпт;
// второе вхождение того же имени — коллизия (pi оставляет первое)
mkdirSync(join(agentDir, "skills", "no-desc"), { recursive: true });
writeFileSync(join(agentDir, "skills", "no-desc", "SKILL.md"), "---\nname: no-desc\n---\n\nbody\n");
mkdirSync(join(agentDir, "skills", "explicit-only"), { recursive: true });
writeFileSync(join(agentDir, "skills", "explicit-only", "SKILL.md"),
	"---\nname: explicit-only\ndescription: только по /вызову\ndisable-model-invocation: true\n---\n\nbody\n");
mkdirSync(join(agentDir, "skills", "demo-skill-copy"), { recursive: true });
writeFileSync(join(agentDir, "skills", "demo-skill-copy", "SKILL.md"),
	"---\nname: demo-skill\ndescription: дубль имени\n---\n\nbody\n");

await check("surface: правила загрузки скиллов pi (описание, флаги, коллизии, разметка)", () => {
	const envFix = { ...env, PI_CODING_AGENT_DIR: agentDir,
		// ~/.agents на хосте содержит свои скиллы — тест не должен их видеть
		SESSION_INSIGHTS_SKILL_ROOTS: "" };
	const s = JSON.parse(execFileSync("python3", [join(SCRIPTS, "surface.py"), "--json"], { encoding: "utf8", env: envFix }));
	assert(s.totals.skills_count === 1, `skills=${s.totals.skills_count} (no-desc/disable/коллизия не должны считается)`);
	const one = s.skills[0];
	assert(one.name === "demo-skill", one.name);
	// блочный скаляр целиком, а не первая строка
	assert(one.description_chars > 60, `description_chars=${one.description_chars}`);
	// 97 символов xml-разметки на скилл + name + description + путь
	assert(one.always_on_chars === 97 + one.name.length + one.description_chars + one.path.length,
		`always_on_chars=${one.always_on_chars}`);
	assert(s.totals.skills_always_on_chars >= 281 + one.always_on_chars, "шапка блока не учтена");
	assert(one.body_chars < one.description_chars * 100, "тело не должно входить в always-on");
	assert(s.agents_md.length === 1 && s.totals.agents_md_chars > 0, JSON.stringify(s.agents_md));
});

await check("surface: фильтры -skills/! и [] из settings.json (реально загружаемое, не диск)", () => {
	// фейковый git-пакет в фикстуре: pi кладёт клоны в <agentDir>/git/<host>/<owner>/<repo>
	const pkg = join(agentDir, "git", "github.com", "acme", "pkg");
	const pkgOff = join(agentDir, "git", "github.com", "acme", "off");
	for (const [dir, name] of [[pkg, "alpha"], [pkg, "beta"], [pkg, "gamma"], [pkgOff, "dead"]]) {
		mkdirSync(join(dir, "skills", name), { recursive: true });
		writeFileSync(join(dir, "skills", name, "SKILL.md"),
			`---\nname: ${name}-skill\ndescription: описание ${name}\n---\n\nbody\n`);
	}
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [
		{ source: "git:github.com/acme/pkg@master", skills: ["-skills/beta", "!skills/g*"] },
		{ source: "git:github.com/acme/off", skills: [] },
	] }));
	const envFix = { ...env, PI_CODING_AGENT_DIR: agentDir, SESSION_INSIGHTS_SKILL_ROOTS: "" };
	const s = JSON.parse(execFileSync("python3", [join(SCRIPTS, "surface.py"), "--json"], { encoding: "utf8", env: envFix }));
	const names = s.skills.map((x) => x.name).sort();
	assert(JSON.stringify(names) === JSON.stringify(["alpha-skill", "demo-skill"]), names.join(","));
	// на диске 5 (demo + pkg×3 + off×1), исключены beta (путь), gamma (glob), dead ([]-пакет)
	assert(s.totals.skills_on_disk_count === 5 && s.totals.skills_excluded_count === 3,
		JSON.stringify(s.totals));
	// исключённые не платят: вес только по загруженным
	assert(s.totals.skills_always_on_chars >= 281 &&
		s.totals.skills_always_on_chars < 281 + 4 * 300, JSON.stringify(s.totals));
	// без settings.json пакетные клоны — сироты: pi их не грузит вообще
	rmSync(join(agentDir, "settings.json"));
	const s2 = JSON.parse(execFileSync("python3", [join(SCRIPTS, "surface.py"), "--json"], { encoding: "utf8", env: envFix }));
	assert(s2.totals.skills_count === 1 && s2.totals.skills_on_disk_count === 5
		&& s2.totals.skills_excluded_count === 4, JSON.stringify(s2.totals));
	// фикстуру убираем целиком: следующие проверки считают свои 1 скилл на диске
	rmSync(join(agentDir, "git"), { recursive: true, force: true });
});

await check("surface: открытия скиллов за окно и кандидаты на вычёркивание", () => {
	const envFix = { ...env, PI_CODING_AGENT_DIR: agentDir, SESSION_INSIGHTS_SKILL_ROOTS: "" };
	const s = JSON.parse(execFileSync("python3", [join(SCRIPTS, "surface.py"), "--json"], { encoding: "utf8", env: envFix }));
	const one = s.skills[0];
	assert(one.loads === 1 && one.loads_auto === 1, JSON.stringify(one));
	assert(one.chars_per_load === one.always_on_chars, `chars_per_load=${one.chars_per_load}`);
	assert(s.usage.sessions_in_window === 12, JSON.stringify(s.usage));
	assert(s.usage.never_loaded.length === 0, JSON.stringify(s.usage.never_loaded));
	// второй скилл, который никто не открывал, должен попадать в never_loaded
	mkdirSync(join(agentDir, "skills", "dead-skill"), { recursive: true });
	writeFileSync(join(agentDir, "skills", "dead-skill", "SKILL.md"),
		"---\nname: dead-skill\ndescription: никто его не звал\n---\n\nbody\n");
	const s2 = JSON.parse(execFileSync("python3", [join(SCRIPTS, "surface.py"), "--json"], { encoding: "utf8", env: envFix }));
	assert(s2.usage.never_loaded.join() === "dead-skill", JSON.stringify(s2.usage));
	assert(s2.usage.never_loaded_chars > 0, "вес never-loaded не посчитан");
	const md = execFileSync("python3", [join(SCRIPTS, "surface.py"), "--no-usage"], { encoding: "utf8", env: envFix });
	assert(!md.includes("открыт за окно"), "--no-usage всё равно печатает колонку открытий");
});

await check("insights: guard блокирует, а то же правило лежит в AGENTS.md", () => {
	const envFix = { ...env, PI_CODING_AGENT_DIR: agentDir, SESSION_INSIGHTS_SKILL_ROOTS: "" };
	const d = JSON.parse(execFileSync("python3", [join(SCRIPTS, "insights.py"),
		"--since", "60d", "--json"], { encoding: "utf8", env: envFix }));
	const rows = d.guard_vs_prose;
	const hit = rows.find((r) => r.rule);
	assert(hit, "не найдено пересечение: " + JSON.stringify(rows).slice(0, 400));
	assert(hit.sig.includes("edit-fresh"), JSON.stringify(hit));
	assert(hit.rule.path.endsWith(join(agentDir, "AGENTS.md")), JSON.stringify(hit.rule));
	// не-guard ошибки в этот раздел попадать не должны
	assert(rows.every((r) => /guard|edit-fresh|заблокировано|blocked/i.test(r.sig)),
		JSON.stringify(rows.map((r) => r.sig)));
	const md = execFileSync("python3", [join(SCRIPTS, "insights.py"), "--since", "60d"],
		{ encoding: "utf8", env: envFix });
	assert(md.includes("Guard против текста"), "нет секции guard vs prose");
});

await check("surface: пустой агент-каталог не роняет и даёт нули", () => {
	const envEmpty = { ...env, PI_CODING_AGENT_DIR: join(tmp, "agent-empty"),
		SESSION_INSIGHTS_SKILL_ROOTS: "" };
	const s = JSON.parse(execFileSync("python3", [join(SCRIPTS, "surface.py"), "--json"], { encoding: "utf8", env: envEmpty }));
	assert(s.totals.always_on_chars === 0 && s.totals.skills_count === 0, JSON.stringify(s.totals));
});

// ── ledger.py ──

const ledgerPath = env.SESSION_INSIGHTS_LEDGER;
await check("ledger: add без проверяемого pattern отклонён", () => {
	const r = spawnSync("python3", [join(SCRIPTS, "ledger.py"), "add",
		"--id", "nope", "--cue", "c", "--component", "skill", "--lesson", "l",
		"--evidence", "9 сессий — 74 ошибки edit"], { encoding: "utf8", env });
	assert(r.status === 2, `exit=${r.status}`);
	assert((r.stderr + r.stdout).toLowerCase().includes("check"), r.stderr + r.stdout);
});

await check("ledger: --file задаёт журнал и приоритетен над SESSION_INSIGHTS_LEDGER", () => {
	const cliLedger = join(tmp, "cli-ledger.md");
	const e2 = { ...env, SESSION_INSIGHTS_LEDGER: join(tmp, "env-ledger.md") };
	const out = execFileSync("python3", [join(SCRIPTS, "ledger.py"), "add", "--file", cliLedger,
		"--id", "flag", "--cue", "edit падает file changed", "--component", "skill",
		"--lesson", "l", "--evidence", "9 сессий — 27 ошибок edit", "--check", "Could not find"],
		{ encoding: "utf8", env: e2 });
	assert(out.includes(cliLedger), out);
	assert(existsSync(cliLedger), "файл по --file не создан");
	assert(!existsSync(e2.SESSION_INSIGHTS_LEDGER), "запись ушла в env-путь, а не в --file");
	// остальные команды читают/пишут тот же файл с флагом
	const listed = JSON.parse(execFileSync("python3", [join(SCRIPTS, "ledger.py"), "list",
		"--file", cliLedger, "--json"], { encoding: "utf8", env: e2 }));
	assert(listed.length === 1 && listed[0].id === "flag", JSON.stringify(listed));
	execFileSync("python3", [join(SCRIPTS, "ledger.py"), "adopt", "--id", "flag",
		"--file", cliLedger], { encoding: "utf8", env: e2 });
	assert(readFileSync(cliLedger, "utf8").includes("adopted"), "adopt не дошёл до --file");
});

await check("ledger: add/adopt/check/writeback работают на fixtures", () => {
	run("ledger.py", ["add", "--id", "edit-fresh", "--cue", "edit падает file changed",
		"--component", "guard", "--lesson", "требовать перечитать файл перед edit",
		"--evidence", "4 сессии fixtures — 9 одинаковых ошибок edit",
		"--confidence", "medium", "--check", "Could not find edits",
		"--scope", "fixtures", "--window", "20"]);
	assert(existsSync(ledgerPath), "ledger.md не создан");
	const listed = JSON.parse(run("ledger.py", ["list", "--json"]));
	assert(listed.length === 1 && listed[0].id === "edit-fresh", JSON.stringify(listed));
	assert(listed[0].verdict === "proposed", listed[0].verdict);

	run("ledger.py", ["adopt", "--id", "edit-fresh"]);
	const after = JSON.parse(run("ledger.py", ["list", "--json"]))[0];
	assert(after.verdict.startsWith("adopted"), after.verdict);

	// fixtures все «до» даты принятия (сегодня) => после нет наблюдений => confounded
	const chk = JSON.parse(run("ledger.py", ["check", "--id", "edit-fresh", "--since", "120d", "--json"]))[0];
	assert(chk.verdict_suggested === "confounded", JSON.stringify(chk));
	run("ledger.py", ["check", "--id", "edit-fresh", "--apply"]);
	const final = JSON.parse(run("ledger.py", ["list", "--json"]))[0];
	assert(final.verdict === "confounded", final.verdict);
});

await check("ledger: ноль с обеих сторон => confounded, а не 'no observed effect'", () => {
	const emptyLedger = join(tmp, "ledger-empty.md");
	const out = execFileSync("python3", ["-c", `
import sys, os, pathlib
from types import SimpleNamespace
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import ledger as L
day = datetime.now(timezone.utc)
d = pathlib.Path(os.environ["SI_TMP"]); d.mkdir(exist_ok=True)
def mk(off):
    p = d / f"s{off}.jsonl"; p.write_text("ничего релевантного")
    return SimpleNamespace(path=p, cwd="/proj/x", started_at=day + timedelta(days=off))
ss = [mk(-i) for i in range(1, 7)] + [mk(i) for i in range(1, 7)]
e = {"id": "x", "check": 'pattern="no-such-pattern" window=20d',
     "verdict": "adopted " + day.strftime("%Y-%m-%d")}
r = L.measure_change(e, ss)
print(r["verdict_suggested"], r["before_sessions"], r["after_sessions"], "ни до ни после" in r.get("why", ""))
`], { encoding: "utf8", env: { ...env, SESSION_INSIGHTS_LEDGER: emptyLedger, SI_TMP: join(tmp, "zero") } });
	assert(out.trim() === "confounded 6 6 True", out.trim());
});

await check("ledger: сессия через дату принятия разносится по записям, а не целиком в «до»", () => {
	const out = execFileSync("python3", ["-c", `
import sys, json, pathlib, os
from types import SimpleNamespace
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import ledger as L
day = datetime.now(timezone.utc)
d = pathlib.Path(os.environ["SI_TMP"]); d.mkdir(exist_ok=True)
start = day - timedelta(days=30)
p = d / "straddle.jsonl"
lines = []
for off, n in ((-20, 2), (5, 3)):        # 2 записи до принятия, 3 после
    ts = int((day + timedelta(days=off)).timestamp() * 1000)
    for i in range(n):
        lines.append(json.dumps({"type": "message",
            "message": {"timestamp": ts + i, "role": "user", "content": [{"type": "text", "text": "boom"}]}}))
p.write_text("\\n".join(lines) + "\\n")
ss = [SimpleNamespace(path=p, cwd="/proj/x", started_at=start,
                      last_at=day + timedelta(days=5), models={"m1"})]
e = {"id": "straddle", "check": 'pattern="boom" window=60d',
     "verdict": "adopted " + day.strftime("%Y-%m-%d")}
r = L.measure_change(e, ss)
print(r["before_hits"], r["after_hits"], r["before_sessions"], r["after_sessions"],
      r["straddling_sessions"])
`], { encoding: "utf8", env: { ...env, SI_TMP: join(tmp, "straddle") } });
	assert(out.trim() === "2 3 1 1 1", out.trim());
});

await check("ledger: в окне менялась модель => confounded, а не helped", () => {
	const out = execFileSync("python3", ["-c", `
import sys, pathlib, os
from types import SimpleNamespace
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import ledger as L
day = datetime.now(timezone.utc)
d = pathlib.Path(os.environ["SI_TMP"]); d.mkdir(exist_ok=True)
ss = []
for i, (off, model) in enumerate([(-20, "glm"), (-19, "glm"), (-18, "glm"), (-17, "glm"),
                                  (-16, "glm"), (-15, "glm"), (1, "qwen"), (2, "qwen"),
                                  (3, "qwen"), (4, "qwen"), (5, "qwen"), (6, "qwen")]):
    st = day + timedelta(days=off)
    p = d / f"m{i}.jsonl"
    p.write_text("\\n".join('{"type":"message","message":{"timestamp":%d,"content":[]}}'
                           % int(st.timestamp() * 1000) for _ in range(4)) + "\\n")
    # до принятия паттерн частый, после нулевой: без учёта модели это выглядело бы helped
    p.write_text(p.read_text() + ("boom\\n" * 4 if model == "glm" else ""), encoding="utf-8")
    ss.append(SimpleNamespace(path=p, cwd="/proj/x", started_at=st, models={model}))
e = {"id": "models", "check": 'pattern="boom" window=30d',
     "verdict": "adopted " + day.strftime("%Y-%m-%d")}
r = L.measure_change(e, ss)
print(r["verdict_suggested"], "менялась модель" in r.get("why", ""),
      r.get("model_confounder", "") != "")
`], { encoding: "utf8", env: { ...env, SI_TMP: join(tmp, "models") } });
	assert(out.trim() === "confounded True True", out.trim());
});

await check("ledger: recall подтягивает проект, дубли cue и уже провалившиеся правки", () => {
	const led = join(tmp, "recall.md");
	const e2 = { ...env, SESSION_INSIGHTS_LEDGER: led };
	const py = (args) => execFileSync("python3", [join(SCRIPTS, "ledger.py"), ...args],
		{ encoding: "utf8", env: e2 });
	py(["add", "--id", "one", "--cue", "edit падает на несовпадении oldText",
		"--component", "guard", "--lesson", "требовать read", "--evidence", "9 сессий — 27 ошибок",
		"--check", "Could not find", "--scope", "fixtures"]);
	const add2 = spawnSync("python3", [join(SCRIPTS, "ledger.py"), "add", "--id", "two",
		"--cue", "edit падает на несовпадении oldText повторно", "--component", "snippet",
		"--lesson", "другая форма", "--evidence", "4 сессии — 12 ошибок", "--check", "Could not find"],
		{ encoding: "utf8", env: e2 });
	assert(add2.status === 0 && add2.stderr.includes("похож на one"), add2.stderr);
	py(["verdict", "--id", "two", "--verdict", "hurt"]);
	const r = JSON.parse(py(["recall", "--cwd", "/fixtures/proj",
		"--cue", "edit падает на несовпадении oldText", "--json"]));
	assert(r.total === 2 && r.open === 1, JSON.stringify({ t: r.total, o: r.open }));
	assert(r.entries[0].id === "one" && r.entries[0].project_match, JSON.stringify(r.entries));
	assert(r.entries.some((e) => e.id === "two" && e.verdict === "hurt"), "провалившаяся правка не видна");
	assert(r.duplicate_cues.length === 1, JSON.stringify(r.duplicate_cues));
});

await check("ledger: prune уносит только старые закрытые, ручной текст остаётся", () => {
	const led = join(tmp, "recall.md");
	const e2 = { ...env, SESSION_INSIGHTS_LEDGER: led };
	const py = (args) => execFileSync("python3", [join(SCRIPTS, "ledger.py"), ...args],
		{ encoding: "utf8", env: e2 });
	writeFileSync(led, readFileSync(led, "utf8").replace("### one", "## Ручная заметка\nне удалять\n\n### one"));
	assert(py(["prune", "--stale", "0", "--dry-run"]).includes("к уносу: two"), "dry-run не нашёл two");
	assert(py(["prune", "--stale", "0"]).includes("унесено 1: two"), "prune не сработал");
	const r = JSON.parse(py(["recall", "--json"]));
	assert(r.total === 1 && r.entries[0].id === "one", JSON.stringify(r.entries));
	assert(readFileSync(led, "utf8").includes("не удалять"), "ручной текст удалён prune");
	assert(readFileSync(join(tmp, "recall-archive.md"), "utf8").includes("verdict: hurt"), "архив пуст");
});

await check("ledger: control-группа объясняет падение — не helped, а no observed effect", () => {
	const out = execFileSync("python3", ["-c", `
import sys, json, pathlib, os
from types import SimpleNamespace
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import ledger as L
day = datetime.now(timezone.utc)
d = pathlib.Path(os.environ["SI_TMP"]); d.mkdir(exist_ok=True)

def sess(i, off, cwd, booms):
    st = day + timedelta(days=off)
    p = d / f"s{i}.jsonl"
    lines = [json.dumps({"type": "message", "message": {"timestamp": int(st.timestamp() * 1000),
            "role": "user", "content": [{"type": "text", "text": "boom " * booms}]}})]
    p.write_text("\\n".join(lines) + "\\n")
    return SimpleNamespace(path=p, cwd=cwd, started_at=st, models={"m"})

# группа правки (scope=proj-a): было 4 захода на сессию, стало 1 — выглядит как helped.
# контроль (другие проекты) упал ровно так же: значит правка ни при чём.
ss = ([sess(i, -20, "/x/proj-a", 4) for i in range(6)]
      + [sess(10 + i, 2, "/x/proj-a", 1) for i in range(6)]
      + [sess(20 + i, -20, "/x/proj-b", 4) for i in range(6)]
      + [sess(30 + i, 2, "/x/proj-b", 1) for i in range(6)])
e = {"id": "did", "check": 'pattern="boom" scope=proj-a window=30d',
     "verdict": "adopted " + day.strftime("%Y-%m-%d")}
r = L.measure_change(e, ss)
print(r["verdict_suggested"], r.get("relative_change"), r.get("control_ratio"),
      r["before_per_session"], r["after_per_session"])
`], { encoding: "utf8", env: { ...env, SI_TMP: join(tmp, "did"),
		SESSION_INSIGHTS_LEDGER: join(tmp, "did-empty.md") } });
	// сырые частоты 4 -> 1 (ratio 0.25), контроль 4 -> 1 (0.25): относительный эффект 1.0
	assert(out.trim() === "no observed effect 1.0 0.25 4.0 1.0", out.trim());
});

await check("ledger: scope списком через запятую — обе группы правки, контроль вне их", () => {
	mkdirSync(join(tmp, "csc"), { recursive: true });
	const out = execFileSync("python3", ["-c", `
import sys, pathlib, os, json
from types import SimpleNamespace
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import ledger as L
day = datetime.now(timezone.utc)
d = pathlib.Path(os.environ["SI_TMP"])
def sess(i, off, cwd, booms):
    st = day + timedelta(days=off)
    p = d / f"cs{i}.jsonl"
    p.write_text(json.dumps({"type": "message", "message": {"timestamp": int(st.timestamp() * 1000),
        "role": "user", "content": [{"type": "text", "text": "boom " * booms}]}}) + "\\n")
    return SimpleNamespace(path=p, cwd=cwd, started_at=st, models={"m"})
# правка живёт в двух проектах; контроль — только proj-b
ss = ([sess(i, -10, "/x/proj-a", 2) for i in range(6)]
      + [sess(10 + i, 2, "/x/proj-c", 1) for i in range(6)]
      + [sess(20 + i, -10, "/x/proj-b", 2) for i in range(6)]
      + [sess(30 + i, 2, "/x/proj-b", 1) for i in range(6)])
e = {"id": "cs", "check": 'pattern="boom" scope=proj-a,proj-c window=30d',
     "verdict": "adopted " + day.strftime("%Y-%m-%d")}
r = L.measure_change(e, ss)
print(r["before_sessions"], r["after_sessions"], r.get("control_sessions"))
`], { encoding: "utf8", env: { ...env, SI_TMP: join(tmp, "csc"),
		SESSION_INSIGHTS_LEDGER: join(tmp, "did-empty.md") } });
	// before: 6 сессий proj-a; after: 6 сессий proj-c (обе части scope); контроль: 6/6 proj-b
	assert(out.trim() === "6 6 [6, 6]", out.trim());
});

await check("ledger: verdict сохраняет ручной текст и неизвестные поля", () => {
	const text = readFileSync(ledgerPath, "utf8");
	writeFileSync(ledgerPath, text.replace("### edit-fresh", "## Ручные заметки\nне удалять\n\n### edit-fresh") + "\n### extra\nid-extra\ncue: c\nstatus: draft\n");
	run("ledger.py", ["verdict", "--id", "extra", "--verdict", "helped"]);
	const after = readFileSync(ledgerPath, "utf8");
	assert(after.includes("не удалять"), "ручной текст удалён из журнала");
	assert(after.includes("status: draft"), "неизвестное поле удалено");
	assert(after.includes("verdict: helped"), "verdict не записан: " + after);
	assert(after.includes("### edit-fresh"), "чужая запись пропала");
});

await check("ledger: битый regex в check — confounded, а не traceback", () => {
	const out = execFileSync("python3", ["-c", `
import sys, pathlib, os
from types import SimpleNamespace
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import ledger as L
day = datetime.now(timezone.utc)
p = pathlib.Path(os.environ["SI_TMP"]) / "broken.jsonl"
p.write_text("x")
ss = [SimpleNamespace(path=p, cwd="/proj/x", started_at=day - timedelta(days=i)) for i in range(1, 8)]
e = {"id": "brk", "check": 'pattern="(" window=20d', "verdict": "adopted " + day.strftime("%Y-%m-%d")}
r = L.measure_change(e, ss)
print(r["verdict_suggested"], "битый regex" in r.get("why", ""))
`], { encoding: "utf8", env: { ...env, SI_TMP: join(tmp, "zero") } });
	assert(out.trim() === "confounded True", out.trim());
});

await check("sessions: окно --since по последней активности, не по дате начала", () => {
	const out = execFileSync("python3", ["-c", `
import sys
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import sessions as S
now = datetime.now(timezone.utc)
def mk(days, hours):
    s = S.SessionSummary(path=None)
    s.started_at = now - timedelta(days=days)
    s.last_at = now - timedelta(hours=hours)
    return s
f = S.Filters(since=now - timedelta(days=1))
print(f.matches(mk(10, 1)), f.matches(mk(0, 1)), f.matches(mk(10, 240)))
`], { encoding: "utf8", env });
	assert(out.trim() === "True True False", out.trim());
});

// ── tools.py ──

await check("insights: автоматическая сессия вне дайджеста, с --all возвращается", () => {
	const plain = JSON.parse(run("insights.py", ["--since", "60d", "--json"]));
	const withAuto = JSON.parse(run("insights.py", ["--since", "60d", "--all", "--json"]));
	assert(plain.totals.sessions === 12, `без --all sessions=${plain.totals.sessions}`);
	assert(plain.totals.automation_skipped === 1, `automation_skipped=${plain.totals.automation_skipped}`);
	assert(withAuto.totals.sessions === 13, `с --all sessions=${withAuto.totals.sessions}`);
	// и в фильтре по проекту флаг не должен обнулять выборку
	const cwdAuto = JSON.parse(run("insights.py", ["--since", "60d", "--all", "--cwd", "fixtures", "--json"]));
	assert(cwdAuto.totals.sessions === 13, `--all --cwd sessions=${cwdAuto.totals.sessions}`);
});

await check("tools: --with-subagents выносит детей в отдельную таблицу", () => {
	const plain = JSON.parse(run("tools.py", ["--since", "60d", "--json"]));
	assert(plain.sessions === 12, `без детей sessions=${plain.sessions}`);
	assert(!plain.tools.childtool, "ребёнок попал в родительскую таблицу");
	assert(!plain.subagents, `subagents=${JSON.stringify(plain.subagents)}`);
	const withSub = JSON.parse(run("tools.py", ["--since", "60d", "--with-subagents", "--json"]));
	assert(withSub.sessions === 12, `с детьми parents=${withSub.sessions}`);
	assert(withSub.subagents && withSub.subagents.sessions === 1,
		`subagents=${JSON.stringify(withSub.subagents && withSub.subagents.sessions)}`);
	assert(withSub.subagents.tools.childtool.calls === 1,
		JSON.stringify(withSub.subagents.tools.childtool));
});

await check("tools: таблица по тулзам, вес вывода и классы ошибок на fixtures", () => {
	const r = JSON.parse(run("tools.py", ["--since", "60d", "--json"]));
	assert(r.sessions === 12, `sessions=${r.sessions}`);
	// 3 сессии по 3 промаха edit (i=0,4,8) + 1 блокировка edit-fresh (i=6;
	// у i=0 guardErrors = 0, то есть ложь, и блок в этой сессии не пишется)
	assert(r.tools.edit.calls === 10 && r.tools.edit.errors === 10, `edit=${JSON.stringify(r.tools.edit)}`);
	// readWhole во всех 12 сессиях + чтение SKILL.md в i=0; сессию читает 10
	// различных short_id (у фикстур id для i=10 и i=11 сходятся на первых 8 символах)
	assert(r.tools.read.calls === 13 && r.tools.read.errors === 0 && r.tools.read.sessions === 10,
		`read=${JSON.stringify(r.tools.read)}`);
	assert(r.tools.bash.calls === 4 && r.tools.bash.err_pct === 100, `bash=${JSON.stringify(r.tools.bash)}`);
	assert(r.error_classes["edit: блок edit-fresh (не читан / протух)"] === 1, JSON.stringify(r.error_classes));
	assert(r.tools.read.ms_median !== undefined && r.out_bytes > 0, "нет веса вывода/длительности");
});

await check("tools: --edit-miss считает хинт и следующий вызов", () => {
	const md = run("tools.py", ["--since", "60d", "--edit-miss"]);
	const miss = md.split("### Промах oldText (edit)")[1];
	assert(miss, "нет секции промаха oldText");
	assert(/промахов: 9, хинт приложен: 0/.test(miss), miss);
	assert(/без хинта: 9/.test(miss), miss);
	assert(/6x повторный edit сразу/.test(miss), miss);
});

await check("tools: --started-since режет окно по дате начала, а не по активности", () => {
	const all = JSON.parse(run("tools.py", ["--since", "60d", "--json"]));
	const cut = JSON.parse(run("tools.py", ["--since", "60d", "--started-since", isoDay("2026-11-06"), "--json"]));
	assert(all.sessions === 12 && cut.sessions === 7, `all=${all.sessions} cut=${cut.sessions}`);
	const auto = JSON.parse(run("tools.py", ["--since", "60d", "--all", "--json"]));
	assert(auto.sessions === 13, `tools --all sessions=${auto.sessions}`);
	const empty = spawnSync("python3", [join(SCRIPTS, "tools.py"), "--since", "60d",
		"--started-since", "2030-01-01"], { encoding: "utf8", env });
	assert(empty.status === 1, `exit=${empty.status}`);
});

await check("tools: --started-since принят и остальными скриптами", () => {
	const ins = JSON.parse(run("insights.py", ["--since", "60d", "--started-since", isoDay("2026-11-06"), "--json"]));
	assert(ins.totals.sessions === 7, `insights sessions=${ins.totals.sessions}`);
	const pr = JSON.parse(run("probe.py", ["--kind", "text", "--pattern", "Could not find edits",
		"--since", "60d", "--started-since", isoDay("2026-11-06"), "--json"]));
	assert(pr.sessions === 7 && pr.hits > 0, JSON.stringify(pr));
});

await check("sessions: Filters.started_since отсекает и старую живую сессию, и сессию без даты", () => {
	const out = execFileSync("python3", ["-c", `
import sys
from datetime import datetime, timedelta, timezone
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import sessions as S
now = datetime.now(timezone.utc)
def mk(days, hours):
    s = S.SessionSummary(path=None)
    s.started_at = None if days is None else now - timedelta(days=days)
    s.last_at = now - timedelta(hours=hours)
    return s
f = S.Filters(started_since=now - timedelta(days=3))
print(f.matches(mk(5, 1)), f.matches(mk(1, 1)), f.matches(mk(None, 1)))
`], { encoding: "utf8", env });
	// сессия, начатая 5 дней назад и живая сегодня — отсекается (в этом смысл флага);
	// без даты начала — тоже, угадывать нечем
	assert(out.trim() === "False True False", out.trim());
});

rmSync(tmp, { recursive: true, force: true });
console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL"));
process.exit(failed.length ? 1 : 0);
