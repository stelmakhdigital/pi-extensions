import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const { RpcBackend } = jiti("../extensions/subagents/rpc-backend.ts");
const { createSubagentSupervisor } = jiti("../extensions/subagents/supervisor.ts");

const root = mkdtempSync(join(tmpdir(), "subagents-rpc-"));
const fakeDir = join(root, "bin");
const sessionDir = join(root, "sessions");
const sessionFile = join(sessionDir, "fake-session.jsonl");
const fakePi = join(fakeDir, "pi");
let backend;
let failingBackend;
let timeoutBackend;
let restartBackend;
let concurrentSupervisor;
const oldPath = process.env.PATH;

try {
	// The fake speaks the same JSONL protocol as Pi and never needs a model.
	const source = `#!/usr/bin/env node
const fs = require("node:fs");
let rest = "";
function send(value) { process.stdout.write(JSON.stringify(value) + "\\n"); }
function response(id, command, data, success = true, error) {
	send({ id, type: "response", command, success, ...(data === undefined ? {} : { data }), ...(error ? { error } : {}) });
}
process.stdin.on("data", (chunk) => {
	rest += chunk.toString();
	let at;
	while ((at = rest.indexOf("\\n")) >= 0) {
		const line = rest.slice(0, at);
		rest = rest.slice(at + 1);
		if (!line.trim()) continue;
		const req = JSON.parse(line);
		if (req.type === "get_state") {
			if (process.env.FAKE_NO_RESPONSE) continue;
			if (process.env.FAKE_STATE_FAIL) response(req.id, "get_state", undefined, false, "state unavailable");
			else response(req.id, "get_state", { isStreaming: false, isCompacting: false, pendingMessageCount: 0, sessionFile: process.env.FAKE_SESSION_FILE });
		} else if (req.type === "prompt") {
			if (req.message === "exit") process.exit(0);
			if (req.message === "busy") {
				response(req.id, "prompt", undefined, false, "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
				continue;
			}
			response(req.id, "prompt", { disposition: req.message === "queued" ? "queued" : "started" });
			send({ type: "agent_start" });
			send({ type: "turn_start" });
			if (req.message === "first") {
				send({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: {} });
			} else {
				send({ type: "tool_execution_end", toolCallId: "call-1", toolName: "read", result: { content: [] }, isError: false, durationMs: 1 });
				send({ type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] });
				send({ type: "agent_end", messages: [], willRetry: false });
				send({ type: "agent_settled", aborted: false });
			}
		} else if (req.type === "abort") {
			response(req.id, "abort", {});
		} else {
			response(req.id, req.type, undefined, false, "unknown command");
		}
	}
});
`;
	mkdirSync(fakeDir, { recursive: true });
	writeFileSync(fakePi, source, { mode: 0o755 });
	chmodSync(fakePi, 0o755);
	process.env.PATH = `${fakeDir}:${oldPath ?? ""}`;
	process.env.FAKE_SESSION_FILE = sessionFile;

	backend = new RpcBackend({ cwd: root, sessionDir, env: { ...process.env } });
	await backend.start();
	assert.equal(backend.status().state, "ready", "start checks get_state and becomes ready");
	assert.equal(await backend.prompt("first"), "started", "prompt returns started disposition");
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(backend.status().state, "running", "agent/tool events mark running");
	assert.equal(backend.status().currentTool, "read", "tool start is visible");
	assert.ok(backend.status().lastEventAt, "last event timestamp is recorded");

	assert.equal(await backend.prompt("queued"), "queued", "queued disposition is preserved");
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(backend.status().state, "waiting", "agent_settled marks waiting");
	assert.equal(backend.status().currentTool, undefined, "tool end clears current tool");

	await assert.rejects(backend.prompt("busy"), /Agent is already processing/, "native streaming error is returned");
	assert.match(backend.status().error ?? "", /Agent is already processing/, "error is visible in status");
	assert.notEqual(backend.status().state, "dead", "prompt error does not mean process death");

	await backend.abort();
	await backend.kill();
	assert.equal(backend.status().state, "dead", "kill marks process dead");

	process.env.FAKE_STATE_FAIL = "1";
	failingBackend = new RpcBackend({ cwd: root, sessionDir: join(root, "fail-sessions"), env: { ...process.env } });
	await assert.rejects(failingBackend.start(), /state unavailable/, "get_state failure aborts startup");
	assert.equal(failingBackend.status().state, "dead", "failed startup cleans up the child");
	await failingBackend.kill();

	process.env.FAKE_NO_RESPONSE = "1";
	timeoutBackend = new RpcBackend({ cwd: root, sessionDir: join(root, "timeout-sessions"), requestTimeoutMs: 50, env: { ...process.env } });
	await assert.rejects(timeoutBackend.start(), /timed out/, "unresponsive RPC startup has a deadline");
	assert.equal(timeoutBackend.status().state, "dead", "timeout cleans up the child");
	await timeoutBackend.kill();

	delete process.env.FAKE_NO_RESPONSE;
	delete process.env.FAKE_STATE_FAIL;
	restartBackend = new RpcBackend({ cwd: root, sessionDir: join(root, "restart-sessions"), env: { ...process.env } });
	await restartBackend.start();
	await assert.rejects(restartBackend.prompt("exit"), "natural process exit rejects the pending prompt");
	await restartBackend.start();
	assert.equal(restartBackend.status().state, "ready", "RPC backend can restart after a natural exit");
	await restartBackend.kill();

	concurrentSupervisor = createSubagentSupervisor({ cwd: root, stateDir: join(root, "concurrent-instances") });
	const handles = await Promise.all(Array.from({ length: 4 }, (_, index) => concurrentSupervisor.spawn({
		id: `concurrent-${index}`,
		name: `concurrent-${index}`,
		task: "concurrent",
		transport: "rpc",
		cwd: root,
		persistent: true,
	})));
	assert.equal(new Set(handles.map((handle) => handle.id)).size, 4, "concurrent RPC spawns have unique instance IDs");
	assert.equal((await concurrentSupervisor.list()).length, 4, "concurrent instances are all persisted");
	await Promise.all(handles.map((handle) => concurrentSupervisor.kill(handle.id)));
	await concurrentSupervisor.close();
	console.log("subagents rpc supervisor: OK");
} finally {
	if (backend) await backend.kill().catch(() => {});
	if (failingBackend) await failingBackend.kill().catch(() => {});
	if (timeoutBackend) await timeoutBackend.kill().catch(() => {});
	if (restartBackend) await restartBackend.kill().catch(() => {});
	if (concurrentSupervisor) await concurrentSupervisor.close().catch(() => {});
	delete process.env.FAKE_NO_RESPONSE;
	delete process.env.FAKE_STATE_FAIL;
	if (oldPath === undefined) delete process.env.PATH;
	else process.env.PATH = oldPath;
	delete process.env.FAKE_SESSION_FILE;
	rmSync(root, { recursive: true, force: true });
}
