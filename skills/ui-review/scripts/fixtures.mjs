#!/usr/bin/env node
/**
 * Стандартный набор граничных фикстур для UI-экранов: длинные имена, RTL/CJK,
 * суммы, даты, пустое поле, списки 0/1/12/1000, отсутствие прав.
 *
 * Запуск: node fixtures.mjs [--out fixtures.json] [--locale ru-RU]
 * Печатает детерминированный JSON (без времени и случайности), чтобы экран
 * проверялся на одном и том же наборе, а не на «надутых на глаз» данных.
 */
import { writeFileSync } from "node:fs";

const USAGE = "usage: node fixtures.mjs [--out fixtures.json] [--locale ru-RU]";

function parseArgs(argv) {
	const opts = { locale: "ru-RU", out: "" };
	const args = [...argv];
	while (args.length) {
		const flag = args.shift();
		if (flag === "--out") {
			const value = args.shift();
			if (!value) { console.error(USAGE); process.exit(2); }
			opts.out = value;
			continue;
		}
		if (flag === "--locale") {
			const value = args.shift();
			if (!value) { console.error(USAGE); process.exit(2); }
			opts.locale = value;
			continue;
		}
		console.error(`неизвестный флаг ${flag}\n${USAGE}`);
		process.exit(2);
	}
	return opts;
}

const opts = parseArgs(process.argv.slice(2));
const money = new Intl.NumberFormat(opts.locale, { style: "currency", currency: "RUB", maximumFractionDigits: 2 });
const number = new Intl.NumberFormat(opts.locale, { maximumFractionDigits: 0 });

const payload = {
	locale: opts.locale,
	names: {
		long: "Александра Константиновна Преображенская-Соколова, руководитель направления международных операций и стратегического планирования — 100+ символов для проверки переполнения",
		medium: "Александра Константиновна Преображенская-Соколова",
		emoji: "Анна 🚀 Петрова",
		rtl: "مستخدم عربي طويل الاسم جداً — 100+ символов",
		cjk: "用户名称很长很长的中文测试文本",
	},
	emails: {
		long: "alexandra.prefobrazhenskaya-sokolova@international-operations-strategy.example.com",
		invalid: "не-email",
	},
	domains: {
		long: "international-operations-strategy.example.com",
	},
	longUrl: "https://example.com/international-operations-strategy/very/long/path/with/many/segments?query=international-operations-strategy&page=1",
	amounts: {
		positive: `+${money.format(999999999)}`,
		negative: money.format(-1284903.57),
		zero: money.format(0),
		exact: money.format(1284903.57),
		compact: number.format(1284903),
	},
	dates: {
		iso: "2026-11-09T14:03:00+03:00",
		withTimezone: "14:03 MSK",
	},
	emptyField: "",
	missingPermission: "—",
	rtlText: "مستخدم عربي طويل الاسم جداً — 100+ символов",
	cjkText: "用户名称很长很长的中文测试文本",
	series: {
		spike: [12, 18, 25, 100000],
		gap: [12, 18, null, 25, 30],
		allZero: [0, 0, 0],
		negative: [-12, -3, 0, 5],
	},
	lists: {
		empty: [],
		one: [{ id: 1, label: "Одна запись" }],
		twelve: Array.from({ length: 12 }, (_, i) => ({ id: i + 1, label: `Запись ${i + 1}` })),
		thousand: Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, label: `Запись ${i + 1}` })),
	},
};

const text = JSON.stringify(payload, null, 2);
if (opts.out) {
	writeFileSync(opts.out, text);
	console.log(`fixtures: ${opts.out} (${text.length} байт)`);
} else {
	console.log(text);
}
