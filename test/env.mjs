/**
 * Окружение, от которого зависят guard'ы. PI_YOLO и PI_SUBAGENT_DEPTH читаются
 * в момент блокировки, так что тест, запущенный из оболочки с `pi --yolo`
 * (дети наследуют PI_YOLO=1), молча проверял бы «всё разрешено» и оставался
 * зелёным. Каждый guard-тест обязан вызвать это до загрузки расширений.
 */
export function isolateGuardEnv() {
	delete process.env.PI_YOLO;
	delete process.env.PI_SUBAGENT_DEPTH;
	// ключи child-режима subagents: тест, запущенный из панели подагента, иначе
	// получает поведение ребёнка (нет UI-регистрации, авто-выход).
	for (const k of [
		"PI_SUBAGENTS_CHILD_ID",
		"PI_SUBAGENTS_ACTIVITY_FILE",
		"PI_SUBAGENTS_SESSION_FILE",
		"PI_SUBAGENTS_AUTO_EXIT",
	]) delete process.env[k];
}
