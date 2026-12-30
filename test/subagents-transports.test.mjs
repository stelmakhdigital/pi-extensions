import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(fileURLToPath(import.meta.url));
const { buildLaunchScript, spawnAgentInternal } = jiti("../extensions/subagents/index.ts");
const root = mkdtempSync(join(tmpdir(), "subagents-transports-"));

try {
	const launchOptions = {
		r: {
			id: "abc123",
			name: "commander-worker",
			task: "work",
			surface: { kind: "pane", target: "%1" },
			backendId: "tmux",
			sessionFile: join(root, "worker.jsonl"),
			activityFile: join(root, "worker.activity.json"),
			launchScript: join(root, "worker.launch.sh"),
			startTime: Date.now(),
			autoExit: false,
			interactive: false,
			phase: "starting",
			stallPingSent: false,
			finished: false,
		},
		def: undefined,
		params: { task: "work" },
		childCwd: root,
		model: undefined,
		childSessionFile: join(root, "worker.jsonl"),
		autoExit: false,
		childProtocol: "none",
		agentName: "worker-a",
	};
	const script = buildLaunchScript(launchOptions);
	const allScript = buildLaunchScript({ ...launchOptions, childExtensions: "all" });
	assert.equal(script.includes("child.ts"), false, "Commander-owned tmux agent must not load subagents child protocol");
	assert.equal(script.includes("agent_done"), false, "child completion tools are absent");
	assert.equal(script.includes("PI_SUBAGENTS_CHILD_ID"), false, "subagents child environment is absent");
	assert.match(script, /PI_CMDER_ROLE=agent/, "Commander agent role is preserved");
	assert.match(script, /PI_CMDER_AGENT=.*worker-a/, "Commander agent name is preserved");
	assert.equal(script.includes("--no-extensions"), true, "default child remains isolated");
	assert.equal(allScript.includes("--no-extensions"), false, "Commander tmux children can load Commander tools");

	const rejected = await spawnAgentInternal({ task: "x", transport: "headless", persistent: true }, {});
	assert.equal(rejected.ok, false, "persistent headless is rejected");
	assert.match(rejected.error, /one-shot/i, "rejection explains one-shot headless semantics");

	console.log("subagents transports: OK");
} finally {
	rmSync(root, { recursive: true, force: true });
}
