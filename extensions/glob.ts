/**
 * Общий glob→RegExp движок диалектов guard'ов (text-guard, injection-guard).
 * Семантика диалектов РАЗНАЯ и это фича — не унифицировать в один язык:
 * - "tg-path-suffix" (text-guard skip): суффикс пути — якорь `(?:^|/)…$`,
 *   `*` не пересекает `/`, `**` — любая глубина. Квир: литеральные `::`
 *   в паттерне разворачиваются как `**` (placeholder исторической реализации,
 *   зафиксирован golden-тестом test/glob.test.mjs).
 * - "ig-full" (injection-guard untrusted/trusted/secretPaths/redactAllow):
 *   полный путь `^…$`, `*` пересекает `/` (жадно).
 * Побайтовая эквивалентность исходным реализациям закреплена в
 * test/glob.test.mjs (эталонные формулы + матрица поведения). Новый диалект —
 * новая ветка здесь + golden-кейсы; менять существующие диалекты нельзя без
 * миграции пользовательских конфигов.
 */
export type GlobDialect = "tg-path-suffix" | "ig-full";

export function globToRegExp(glob: string, dialect: GlobDialect): RegExp {
	const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	if (dialect === "tg-path-suffix") {
		const body = escaped
			.replace(/\*\*/g, "::")
			.replace(/\*/g, "[^/]*")
			.replace(/::/g, ".*")
			.replace(/\?/g, ".");
		return new RegExp(`(?:^|/)${body}$`, "i");
	}
	return new RegExp("^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");
}
