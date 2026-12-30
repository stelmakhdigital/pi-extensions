import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const { createSubagentSupervisor } = jiti("../extensions/subagents/supervisor.ts");
const { SupervisorStore } = jiti("../extensions/subagents/supervisor-store.ts");

const root = mkdtempSync(join(tmpdir(), "subagents-supervisor-"));
const stateDir = join(root, "instances");
const store = new SupervisorStore(stateDir);
const supervisor = createSubagentSupervisor({ cwd: root, stateDir });

const record = (id, transport = "rpc") => ({
	id,
	name: id,
	transport,
	taskId: "T-1",
	sessionFile: join(root, `${id}.jsonl`),
	sessionDir: join(root, id),
	createdAt: new Date().toISOString(),
	state: "ready",
});

try {
	await assert.rejects(
		supervisor.spawn({ name: "bad", task: "x", transport: "invalid", cwd: root }),
		/transport/i,
		"unknown transport is rejected",
	);
	await assert.rejects(
		supervisor.spawn({ name: "bad", task: "x", transport: "headless", persistent: true, cwd: root }),
		/one-shot/i,
		"persistent headless is rejected",
	);

	const first = record("first");
	store.write(first);
	assert.deepEqual(store.read("first"), first, "atomic write/read round trip");
	assert.equal(store.list().length, 1, "list returns stored instances");
	assert.equal(store.read("missing"), undefined, "missing instance is undefined");

	const ids = await Promise.all(Array.from({ length: 32 }, async () => store.newId()));
	assert.equal(new Set(ids).size, ids.length, "concurrent ID allocation is unique");
	await Promise.all(ids.map((id) => store.write(record(id))));
	assert.equal(store.list().length, ids.length + 1, "concurrent per-instance writes are retained");
	assert.equal(readdirSync(stateDir).filter((name) => name.endsWith(".json")).length, ids.length + 1);

	writeFileSync(join(stateDir, "broken.json"), "{not json");
	writeFileSync(join(stateDir, "unknown.json"), JSON.stringify(record("unknown", "invalid")));
	assert.equal(store.read("broken"), undefined, "malformed JSON is skipped");
	assert.equal(store.read("unknown"), undefined, "unknown transport is skipped");
	assert.equal(store.list().length, ids.length + 1, "invalid records do not enter list");

	store.delete("first");
	assert.equal(store.read("first"), undefined, "delete removes instance");
	assert.equal(store.list().some((item) => item.id === "first"), false);

	store.write(record("headless-1", "headless"));
	await supervisor.kill("headless-1");
	assert.equal((await supervisor.status("headless-1"))?.state, "dead", "headless cleanup marks the instance dead");

	console.log("subagents supervisor: OK");
} finally {
	rmSync(root, { recursive: true, force: true });
}
