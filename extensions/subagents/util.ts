/**
 * Мелкие чистые хелперы родительской стороны subagents.
 */
import { execFile } from "node:child_process";

export function execFileAsync(cmd: string, args: string[], timeoutMs = 3000): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
	return new Promise((res) => {
		execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
			if (err) res({ ok: false, error: (err as Error).message.split("\n")[0] });
			else res({ ok: true, stdout: (stdout as string).trim() });
		});
	});
}

export function newId(): string {
	return Math.random().toString(16).slice(2, 10);
}

export function quote(arg: string): string {
	return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function slugify(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, "")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	return slug || "subagent";
}

export function formatElapsedMs(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(totalSec / 3600);
	const m = Math.floor((totalSec % 3600) / 60);
	const s = totalSec % 60;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${s}s`;
	return `${s}s`;
}

export function formatClock(startTime: number): string {
	const totalSec = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
	const m = Math.floor(totalSec / 60);
	const s = totalSec % 60;
	return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

export function formatUsage(r: { usage?: { total: number; cost: number } | undefined }): string | undefined {
	const u = r.usage;
	if (!u || (u.total === 0 && u.cost === 0)) return undefined;
	const cost = u.cost > 0 ? ` · $${u.cost < 0.01 ? u.cost.toFixed(4) : u.cost.toFixed(2)}` : "";
	return ` · ${formatTokens(u.total)} tok${cost}`;
}

export function basenameSafe(file: string): string {
	const base = file.split("/").pop() ?? file;
	return base.length > 24 ? `…${base.slice(-24)}` : base;
}
