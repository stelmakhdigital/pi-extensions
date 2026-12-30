import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const { createSubagentSupervisor } = jiti("../extensions/subagents/supervisor.ts");
const { SupervisorStore } = jiti("../extensions/subagents/supervisor-store.ts");

const root = mkdtempSync(join(tmpdir(), "subagents-recovery-"));
const stateDir = join(root, "instances");
const store = new SupervisorStore(stateDir);
const record = (id, pid) => ({
	id,
	name: id,
	transport: "rpc",
	taskId: "T-recovery",
	sessionFile: join(root, `${id}.jsonl`),
	sessionDir: join(root, id),
	pid,
	createdAt: new Date().toISOString(),
	state: "ready",
});

try {
	store.write(record("live", process.pid));
	store.write(record("dead", 999999999));
	store.write({ ...record("done", process.pid), state: "done" });
	store.write({ ...record("tmux-1", undefined), transport: "tmux", surface: "%1" });
	const supervisor = createSubagentSupervisor({ cwd: root, stateDir });
	const live = await supervisor.status("live");
	assert.equal(live?.state, "waiting", "live process after supervisor restart needs explicit adoption");
	assert.match(live?.error ?? "", /explicit resume/i, "recovery reason is visible");
	assert.equal(live?.pid, process.pid, "live PID is preserved");
	const dead = await supervisor.status("dead");
	assert.equal(dead?.state, "dead", "dead process is marked dead");
	assert.equal((await supervisor.status("done"))?.state, "done", "terminal done records are not overwritten by recovery");
	assert.equal((await supervisor.status("tmux-1"))?.state, "waiting", "tmux records need explicit status after supervisor restart");
	const listed = await supervisor.list("T-recovery");
	assert.deepEqual(new Set(listed.map((item) => item.id)), new Set(["live", "dead", "done", "tmux-1"]), "persistent inventory survives a new supervisor instance");
	await supervisor.close();
	console.log("subagents recovery: OK");
} finally {
	rmSync(root, { recursive: true, force: true });
}
