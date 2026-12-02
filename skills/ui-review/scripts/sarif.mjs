/**
 * SARIF 2.1.0 в один run — чтобы находки ела не только человеческая строка в терминале,
 * но и GitHub code scanning (`upload-sarif`), GitLab SAST report и другие консьюмеры.
 *
 * Формат находки остаётся тем же, что в текстовом отчёте; здесь только сериализация.
 * Уровень обязателен: none | note | warning | error.
 */

const LEVELS = new Set(["none", "note", "warning", "error"]);

/**
 * @param {{name: string, informationUri?: string}} tool
 * @param {Array<{id: string, shortDescription: string, level: string}>} rules
 * @param {Array<{ruleId: string, level: string, message: string, file?: string, line?: number, uri?: string}>} results
 */
export function sarifDocument(tool, rules, results) {
	const level = (v) => (LEVELS.has(v) ? v : "warning");
	return {
		$schema: "https://json.schemastore.org/sarif-2.1.0.json",
		version: "2.1.0",
		runs: [
			{
				tool: {
					driver: {
						name: tool.name,
						...(tool.informationUri ? { informationUri: tool.informationUri } : {}),
						rules: rules.map((r) => ({
							id: r.id,
							shortDescription: { text: r.shortDescription },
							defaultConfiguration: { level: level(r.level) },
						})),
					},
				},
				results: results.map((r) => {
					const result = { ruleId: r.ruleId, level: level(r.level), message: { text: r.message } };
					if (r.file) {
						result.locations = [
							{
								physicalLocation: {
									artifactLocation: { uri: r.file },
									...(r.line ? { region: { startLine: r.line } } : {}),
								},
							},
						];
					} else if (r.uri) {
						// Результат по отрендеренной странице: файла нет, есть адрес и селектор в тексте.
						result.locations = [{ physicalLocation: { artifactLocation: { uri: r.uri } } }];
					}
					return result;
				}),
			},
		],
	};
}
