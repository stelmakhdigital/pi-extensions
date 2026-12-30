import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const { createSubagentSupervisor } = jiti("../extensions/subagents/supervisor.ts");
const root = mkdtempSync(join(tmpdir(), "subagents-headless-live-"));
const fakeBin = join(root, "bin");
const fakePi = join(fakeBin, "pi");
const oldPath = process.env.PATH;
let supervisor;

try {
	mkdirSync(fakeBin, { recursive: true });
	writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const at = args.indexOf("--session");
const session = at >= 0 ? args[at + 1] : undefined;
if (session) setTimeout(() => fs.writeFileSync(session + ".exit", JSON.stringify({ type: "done", exitCode: 0, summary: "ok" })), 100);
`, { mode: 0o755 });
	chmodSync(fakePi, 0o755);
	process.env.PATH = `${fakeBin}:${oldPath ?? ""}`;

	const pi = { getFlag: () => false, on: () => {}, sendMessage: () => {} };
	const ctx = {
		cwd: root,
		isProjectTrusted: () => true,
		hasUI: false,
		mode: "print",
		sessionManager: {
			getSessionDir: () => root,
			getSessionId: () => "headless-live",
			getSessionFile: () => join(root, "parent.jsonl"),
			getBranch: () => [],
		},
		ui: { notify: () => {}, setStatus() {}, setWidget() {} },
	};
	supervisor = createSubagentSupervisor({ cwd: root, pi, ctx });
	const handle = await supervisor.spawn({ name: "headless-live", task: "one shot", transport: "headless", cwd: root, persistent: false });
	assert.equal(handle.transport, "headless");
	assert.equal(typeof handle.pid, "number", "headless spawn returns a process pid");
	assert.ok(existsSync(handle.sessionFile), "child session file is created");

	let status;
	for (let i = 0; i < 60; i++) {
		status = await supervisor.status(handle.id);
		if (status?.state === "done") break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.equal(status?.state, "done", "headless sidecar completes as done");
	assert.equal(status?.error, undefined, "successful headless run has no error");
	assert.equal(status?.sessionFile, handle.sessionFile, "status preserves session path");
	await supervisor.close();
	console.log("subagents headless live: OK");
} finally {
	if (supervisor) await supervisor.close().catch(() => {});
	if (oldPath === undefined) delete process.env.PATH;
	else process.env.PATH = oldPath;
	rmSync(root, { recursive: true, force: true });
}
