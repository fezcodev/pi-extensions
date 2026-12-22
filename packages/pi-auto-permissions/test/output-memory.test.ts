import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { commandTerms, OutputMemory, RELATED_OUTPUT_MAX_CHARS, type ToolOutput } from "../output-memory.ts";

const filler = (count: number, word = "unrelated") => Array.from({ length: count }, (_, index) => `${word} line ${index}`).join("\n");

function output(text: string, overrides: Partial<ToolOutput> = {}): ToolOutput {
	return { toolName: "bash", input: { command: "cat log" }, content: [{ type: "text", text }], nested: false, ...overrides };
}

const RUNBOOK = `${filler(120)}\nStop CPAMP for its tarball so SQLite is consistent:\ndocker compose stop cpa-manager-plus\n${filler(120)}`;
const STOP = "cd /opt/homelab && docker compose stop cpa-manager-plus && sudo tar czf cpamp.tar.gz -C cpa-manager-plus .";

describe("output memory", () => {
	test("terms are the names in a command, not its flags or common words", () => {
		assert.deepEqual(
			commandTerms('sudo docker compose --env-file=/opt/homelab/.env -f "docs/cliproxy.md" stop cpa-manager-plus 2>/dev/null'),
			["opt/homelab/.env", "docs/cliproxy.md", "cliproxy.md", "cpa-manager-plus"],
		);
	});

	test("finds the lines about the command's target in the middle of a long output, with context", () => {
		const memory = new OutputMemory();
		memory.remember(output(RUNBOOK, { toolName: "read", input: { path: "docs/cliproxy.md" } }));
		const [related, ...rest] = memory.relatedTo(STOP);
		assert.equal(rest.length, 0);
		assert.equal(related!.from, "read docs/cliproxy.md");
		assert.match(related!.lines, /Stop CPAMP for its tarball[^\n]*\ndocker compose stop cpa-manager-plus/u);
		assert.ok(related!.lines.length < 200, "only the matching lines travel");
	});

	test("covers calls inside a script, and the escaped newlines of a script's JSON result", () => {
		const memory = new OutputMemory();
		memory.remember(output("cpa-manager-plus Up 5 days", { nested: true }));
		memory.remember(output(JSON.stringify({ doc: RUNBOOK }), { toolName: "codemode", input: { code: "…" } }));
		assert.deepEqual(memory.relatedTo(STOP).map((entry) => entry.from), ["bash cat log", "codemode"]);
	});

	test("skips what the evidence stream shows in full, credential files, and tools outside the allowlist", () => {
		const memory = new OutputMemory();
		memory.remember(output("cpa-manager-plus is up"));
		memory.remember(output(RUNBOOK, { toolName: "read", input: { path: "/opt/cpa-manager-plus/.env" } }));
		memory.remember(output(RUNBOOK, { toolName: "mail_read_message", input: {} }));
		assert.deepEqual(memory.relatedTo(STOP), []);
	});

	test("redacts what it keeps", () => {
		const memory = new OutputMemory();
		const secret = "aB3dE5fG7h".repeat(3);
		memory.remember(output(`cpa-manager-plus ADMIN_TOKEN=${secret}`, { nested: true }));
		const [related] = memory.relatedTo(STOP);
		assert.match(related!.lines, /ADMIN_TOKEN=\[redacted\]/u);
	});

	test("a rare name outranks a common one, and the total stays within its cap", () => {
		const memory = new OutputMemory();
		memory.remember(output(`${filler(400, "opt/homelab/thing")}\nbackup-20261222 finished ok\n${filler(400, "opt/homelab/thing")}`));
		const related = memory.relatedTo("ls /opt/homelab/thing backup-20261222");
		const text = related.map((entry) => entry.lines).join("\n");
		assert.match(text, /backup-20261222 finished ok/u);
		assert.ok(text.length <= RELATED_OUTPUT_MAX_CHARS + 50);
	});

	test("forgets the oldest outputs first, and everything on clear", () => {
		const memory = new OutputMemory();
		memory.remember(output("first-target seen", { nested: true }));
		for (let index = 0; index < 40; index++) memory.remember(output(`later-target ${index}`, { nested: true }));
		assert.deepEqual(memory.relatedTo("stat first-target"), []);
		assert.ok(memory.relatedTo("stat later-target").length > 0);
		memory.clear();
		assert.deepEqual(memory.relatedTo("stat later-target"), []);
	});
});
