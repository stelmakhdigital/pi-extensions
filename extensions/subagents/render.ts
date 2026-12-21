/**
 * Рендер-слой родителя: виджет в футере (widgetLines/updateWidget) и отчёт
 * doctor-проверки. updateWidget читает общее состояние из state.ts.
 */
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { RunningSubagent } from "./types.ts";
import { getConfig, getCtx, running } from "./state.ts";
import { formatClock, formatUsage } from "./util.ts";

const WIDGET_KEY = "subagents";
let lastWidgetJson = "";

function activityLabel(r: RunningSubagent): string {
	if (r.phase === "active") {
		const tool = r.lastSnapshot?.toolActive ? r.lastSnapshot.toolName : undefined;
		return tool ? `active · ${tool}` : "active";
	}
	return r.phase === "starting" ? "starting…" : r.phase;
}

export function widgetLines(list: RunningSubagent[]): string[] | undefined {
	const rows = list.filter((r) => !r.finished);
	if (rows.length === 0) return undefined;
	rows.sort((a, b) => a.startTime - b.startTime);
	const width = 64;
	const title = ` Subagents — ${rows.length} running `;
	// Top border must be exactly `width` chars: "╭─" (2) + title + dashes + "╮" (1).
	const top = `╭─${title}${"─".repeat(Math.max(1, width - title.length - 3))}╮`;
	const lines = [top];
	for (const r of rows) {
		const label = `${r.name}${r.agent ? ` (${r.agent})` : ""}`;
		const state = activityLabel(r);
		const usage = formatUsage(r) ?? "";
		const clock = formatClock(r.startTime);
		const row = ` ${clock}  ${truncateToWidth(label, Math.max(8, width - 14 - state.length - usage.length - 2))}  ${state}${usage}`;
		lines.push(truncateToWidth(row.padEnd(width), width));
	}
	lines.push(`╰${"─".repeat(width - 2)}╯`);
	return lines;
}

/** Сброс кэша строк: виджет снесён разрывом сессии — перерисовать принудительно. */
export function invalidateWidget(): void {
	lastWidgetJson = "";
}

export function updateWidget(): void {
	const ui = getCtx()?.ui;
	if (!ui || !getConfig()?.widget.enabled) return;
	const lines = widgetLines([...running.values()]);
	const key = JSON.stringify(lines);
	if (key === lastWidgetJson) return;
	lastWidgetJson = key;
	ui.setWidget(WIDGET_KEY, lines);
}

export interface DoctorCheck {
	name: string;
	ok: boolean;
	warn?: boolean;
	detail?: string;
}

export function renderDoctorReport(checks: DoctorCheck[]): string {
	return checks
		.map((c) => {
			const mark = c.ok ? "✓" : c.warn ? "!" : "✗";
			return `${mark} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`;
		})
		.join("\n");
}
