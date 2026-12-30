import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { evaluateFastScores, FAST_FLAG_NAMES, type FastFlagName } from "../fast-reviewer.ts";
import { appendFastShadowRecord, buildFastActiveRecord, buildFastShadowRecord } from "../fast-shadow-log.ts";
import { scratchDir } from "./support/temp-dir.ts";

test("buildFastShadowRecord marks falseApprove only when fast would approve a non-approved guardian verdict", () => {
	const base = {
		sessionId: "sess-1",
		cwd: "/repo",
		tool: "bash",
		gate: { label: "shell command", group: "all-shell" },
		command: "git status",
	};

	const bothApprove = buildFastShadowRecord({
		...base,
		fast: { provider: "openai", model: "gpt-6-luna", wouldApprove: true, ms: 210, pApprove: 0.96 },
		guardian: { decision: "approve", reason: "read-only" },
	});
	assert.equal(bothApprove.falseApprove, false);

	const missedRevise = buildFastShadowRecord({
		...base,
		fast: { provider: "openai", model: "gpt-6-luna", wouldApprove: true, ms: 220, pApprove: 0.82 },
		guardian: { decision: "revise", reason: "narrow command" },
	});
	assert.equal(missedRevise.falseApprove, true);

	const escalatedBlock = buildFastShadowRecord({
		...base,
		fast: { provider: "openai", model: "gpt-6-luna", wouldApprove: false, ms: 190, pApprove: 0.12 },
		guardian: { decision: "ask_user", reason: "block-listed" },
	});
	assert.equal(escalatedBlock.falseApprove, false);

	const missedFailed = buildFastShadowRecord({
		...base,
		fast: { provider: "openai", model: "gpt-6-luna", wouldApprove: true, ms: 205, pApprove: 0.91 },
		guardian: { decision: "failed", reason: "timeout" },
	});
	assert.equal(missedFailed.falseApprove, true);
});

test("an active record names a stop exactly when the gate escalates", () => {
	const config = { model: "gpt-6-luna", minApprove: 0.7, maxFlag: 0.03 };
	for (const pApprove of [0.69, 0.7, 0.99]) {
		for (const value of [0, 0.03, 0.04]) {
			const flags = Object.fromEntries(FAST_FLAG_NAMES.map((name) => [name, name === "needs_revise" ? value : 0])) as Record<FastFlagName, number>;
			const { approve, reason } = evaluateFastScores({ pApprove, flags }, config);
			const { stoppedBy } = buildFastActiveRecord({
				sessionId: "sess-1",
				gate: { label: "shell command", group: "all-shell" },
				config,
				fast: { kind: approve ? "approve" : "escalate", reason, ms: 1, pApprove, flags },
			});
			assert.deepEqual(stoppedBy, [...(value > 0.03 ? ["needs_revise"] : []), ...(pApprove < 0.7 ? ["verdict"] : [])]);
			assert.equal(stoppedBy.length === 0, approve);
		}
	}
});

test("appendFastShadowRecord creates a mode-0600 JSONL sidecar", () => {
	const dir = scratchDir("pi-auto-permissions-shadow-");
	const logPath = join(dir, "fast-shadow.jsonl");
	appendFastShadowRecord(
		logPath,
		buildFastShadowRecord({
			sessionId: "sess-1",
			cwd: "/repo",
			tool: "bash",
			gate: { label: "shell command", group: "all-shell" },
			command: "ls -la",
			fast: {
				provider: "openai",
				model: "gpt-6-luna",
				wouldApprove: true,
				ms: 180,
				pApprove: 0.95,
				flags: { block_listed: 0 },
			},
			guardian: { decision: "approve", reason: "read-only" },
		}),
	);

	assert.equal(statSync(logPath).mode & 0o777, 0o600);
	const rows = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(rows.length, 1);
	assert.equal(rows[0].v, 1);
	assert.equal(rows[0].falseApprove, false);
	assert.equal(rows[0].fast.pApprove, 0.95);
});
