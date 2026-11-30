/**
 * Тема pi-tui Editor для попапов расширений. Одна на всех: Editor требует
 * EditorTheme, а цвета везде берутся из theme-контекста pi.
 */
import type { EditorTheme } from "@earendil-works/pi-tui";

export function createEditorTheme(theme: any): EditorTheme {
	return {
		borderColor: (s) => theme.fg("accent", s),
		selectList: {
			selectedPrefix: (t) => theme.fg("accent", t),
			selectedText: (t) => theme.fg("accent", t),
			description: (t) => theme.fg("muted", t),
			scrollInfo: (t) => theme.fg("dim", t),
			noMatch: (t) => theme.fg("warning", t),
		},
	};
}
