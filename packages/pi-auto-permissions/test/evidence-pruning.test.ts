import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { applyFullRebuildEviction, nextPruneAt, PRUNE_PROMPT_TOKENS } from "../evidence-pruning.ts";

describe("evidence pruning", () => {
	test("applyFullRebuildEviction collapses only older tool records and preserves keys", () => {
		const records = [
			{ key: "u1", source: "user" as const, text: "USER: do the thing" },
			{ key: "t1", source: "tool" as const, text: 'TOOL bash {"command":"old one"} → success' },
			{ key: "t2", source: "tool" as const, text: 'TOOL read {"path":"/x"} → error' },
			{ key: "a1", source: "assistant" as const, text: "ASSISTANT: working" },
			{ key: "t3", source: "tool" as const, text: 'TOOL bash {"command":"new one"} → success' },
		];
		const evicted = applyFullRebuildEviction(records, 1);
		assert.deepEqual(evicted.map((r) => r.key), ["u1", "t1", "t2", "a1", "t3"]);
		assert.equal(evicted[1].text, 'TOOL bash {"command":"old one"} → success');
		assert.equal(evicted[2].text, 'TOOL read {"path":"/x"} → error');
		assert.equal(evicted[3].text, "ASSISTANT: working");
		assert.equal(evicted[4].text, 'TOOL bash {"command":"new one"} → success');
		// 0 disables; keeping >= count leaves everything verbatim.
		assert.deepEqual(applyFullRebuildEviction(records, 0), records);
		assert.deepEqual(applyFullRebuildEviction(records, 3), records);
	});

	test("applyFullRebuildEviction leaves CUSTOM records verbatim and uncounted", () => {
		const custom = { key: "c1", source: "tool" as const, text: "CUSTOM subagent-notify: done, error" };
		const records = [
			custom,
			{ key: "t1", source: "tool" as const, text: 'TOOL bash {"command":"old"} → success' },
			{ key: "c2", source: "tool" as const, text: "CUSTOM plan-note: middle" },
			{ key: "t2", source: "tool" as const, text: 'TOOL bash {"command":"new"} → error' },
		];
		const evicted = applyFullRebuildEviction(records, 1);
		assert.equal(evicted[0].text, custom.text);
		assert.equal(evicted[1].text, 'TOOL bash {"command":"old"} → success');
		assert.equal(evicted[2].text, "CUSTOM plan-note: middle");
		assert.equal(evicted[3].text, 'TOOL bash {"command":"new"} → error');
		assert.deepEqual(applyFullRebuildEviction(records, 0), records);
		assert.deepEqual(applyFullRebuildEviction(records, 2), records);
	});

	test("an older tool call keeps a bounded head and tail of its command, and drops nested calls and output", () => {
		const long = `TOOL bash {"command":"mkdir /tmp/build && ${"x".repeat(900)}"} → error\nOUTPUT (untrusted excerpt): OUTPUT_CANARY`;
		const newest = { key: "t2", source: "tool" as const, text: "TOOL bash {} → success" };
		const [older] = applyFullRebuildEviction([{ key: "t1", source: "tool", text: long }, newest], 1);
		assert.ok(older!.text.length < 300);
		assert.match(older!.text, /^TOOL bash \{"command":"mkdir \/tmp\/build/u);
		assert.match(older!.text, /→ error$/u);
		assert.ok(!older!.text.includes("OUTPUT_CANARY"));
	});

	test("a conversation that stays large after a rebuild is not rebuilt again until it has grown", () => {
		assert.equal(nextPruneAt(30_000), PRUNE_PROMPT_TOKENS);
		assert.equal(nextPruneAt(200_000), 300_000);
	});
});
