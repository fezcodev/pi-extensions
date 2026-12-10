import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAutoPermissionsConfig } from "../config.ts";
import { detectIndent, patchAutoPermissionsConfig } from "../config-writer.ts";
import { scratchDir } from "./support/temp-dir.ts";

const FIXTURE = {
	systemPromptFile: "system-prompt.md",
	reviewEvidence: { projectInstructions: true, userAnswerTools: ["ask_user_question"] },
	evaluationLog: { enabled: true, path: "./review-evals.jsonl" },
	reviewer: { provider: "openai-codex-free", model: "gpt-5.6-luna", reasoningEffort: "medium", timeoutMs: 30_000 },
	rules: [
		{ pattern: "\\brm\\s", level: "guarded", group: "delete", label: "rm" },
		{ pattern: "\\bshred\\b", level: "guarded", group: "delete", label: "shred" },
	],
	somethingAFutureVersionAdded: { keep: true },
} as const;

function tempDir(): string {
	return scratchDir("pi-auto-permissions-writer-");
}

function fixtureFile(value: unknown = FIXTURE, indent: string | number = 2): string {
	const dir = tempDir();
	const path = join(dir, "config.json");
	const text = typeof value === "string" ? value : `${JSON.stringify(value, null, indent)}\n`;
	writeFileSync(path, text, "utf8");
	writeFileSync(join(dir, "system-prompt.md"), "Review commands.\n", "utf8");
	return path;
}

function read(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("config writer", () => {
	test("patches only the reviewer block", () => {
		const path = fixtureFile();
		patchAutoPermissionsConfig(path, {
			reviewer: { provider: "openai-codex", model: "gpt-5.6-luna", reasoningEffort: "high", timeoutMs: 45_000 },
		});

		const written = read(path);
		assert.deepEqual(written.reviewer, {
			provider: "openai-codex",
			model: "gpt-5.6-luna",
			reasoningEffort: "high",
			timeoutMs: 45_000,
		});
		assert.deepEqual(written.rules, FIXTURE.rules);
		assert.equal(written.systemPromptFile, FIXTURE.systemPromptFile);
		assert.deepEqual(written.reviewEvidence, FIXTURE.reviewEvidence);
		assert.deepEqual(written.evaluationLog, FIXTURE.evaluationLog);
		assert.deepEqual(written.somethingAFutureVersionAdded, FIXTURE.somethingAFutureVersionAdded);
	});

	test("keeps a concurrent edit to another key", () => {
		const path = fixtureFile();
		// Another session rewrites the file after this one loaded it.
		writeFileSync(path, `${JSON.stringify({ ...FIXTURE, ui: { resultDisplayMs: 5000 } }, null, 2)}\n`, "utf8");
		patchAutoPermissionsConfig(path, { enabled: false });
		assert.deepEqual(read(path).ui, { resultDisplayMs: 5000 });
	});

	test("writes enabled false and removes the key when switched back on", () => {
		const path = fixtureFile();
		patchAutoPermissionsConfig(path, { enabled: false });
		assert.equal(read(path).enabled, false);

		patchAutoPermissionsConfig(path, { enabled: true });
		assert.equal(Object.hasOwn(read(path), "enabled"), false);
	});

	test("writes approvalMode and removes the key when set back to auto", () => {
		const path = fixtureFile();
		patchAutoPermissionsConfig(path, { approvalMode: "careful" });
		assert.equal(read(path).approvalMode, "careful");
		assert.equal(loadAutoPermissionsConfig(path).approvalMode, "careful");

		patchAutoPermissionsConfig(path, { approvalMode: "auto" });
		assert.equal(Object.hasOwn(read(path), "approvalMode"), false);
		assert.equal(loadAutoPermissionsConfig(path).approvalMode, "auto");
	});

	test("writes reviewConcurrency and removes the key when set back to the default", () => {
		const path = fixtureFile();
		patchAutoPermissionsConfig(path, { reviewConcurrency: 1 });
		assert.equal(read(path).reviewConcurrency, 1);
		assert.equal(loadAutoPermissionsConfig(path).reviewConcurrency, 1);

		patchAutoPermissionsConfig(path, { reviewConcurrency: 4 });
		assert.equal(Object.hasOwn(read(path), "reviewConcurrency"), false);
		assert.equal(loadAutoPermissionsConfig(path).reviewConcurrency, 4);
	});

	test("preserves the file's indentation and trailing newline", () => {
		const spaces = fixtureFile(FIXTURE, 2);
		patchAutoPermissionsConfig(spaces, { enabled: false });
		const spacesText = readFileSync(spaces, "utf8");
		assert.match(spacesText, /\n {2}"systemPromptFile"/);
		assert.equal(spacesText.endsWith("}\n"), true);

		const tabs = fixtureFile(FIXTURE, "\t");
		patchAutoPermissionsConfig(tabs, { enabled: false });
		const tabsText = readFileSync(tabs, "utf8");
		assert.match(tabsText, /\n\t"systemPromptFile"/);
		assert.equal(tabsText.endsWith("}\n"), true);
	});

	test("detects the indent of a document, defaulting to two spaces", () => {
		assert.equal(detectIndent('{\n    "a": 1\n}\n'), "    ");
		assert.equal(detectIndent('{\n\t"a": 1\n}\n'), "\t");
		assert.equal(detectIndent("{}"), "  ");
		assert.equal(detectIndent(""), "  ");
	});

	test("creates a missing file and its parent directory", () => {
		const path = join(tempDir(), "nested", "config.json");
		patchAutoPermissionsConfig(path, {
			reviewer: { provider: "openai-codex", model: "gpt-5.6-luna", reasoningEffort: "low", timeoutMs: 30_000 },
		});

		assert.deepEqual(Object.keys(read(path)), ["reviewer"]);
		assert.equal(statSync(path).mode & 0o777, 0o600);
	});

	test("refuses to clobber a file that is not a JSON object", () => {
		for (const content of ["[]", '"nope"', "{ not json"]) {
			const path = fixtureFile(content);
			assert.throws(() => patchAutoPermissionsConfig(path, { enabled: false }));
			assert.equal(readFileSync(path, "utf8"), content);
			assert.deepEqual(readdirSync(join(path, "..")).filter((name) => name.endsWith(".tmp")), []);
		}
	});

	test("leaves no temp file behind when the write fails", () => {
		const path = fixtureFile();
		const dir = join(path, "..");
		chmodSync(dir, 0o500);
		assert.throws(() => patchAutoPermissionsConfig(path, { enabled: false }));
		chmodSync(dir, 0o700);
		assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
		assert.equal(existsSync(path), true);
	});

	test("a reviewer patch preserves hand-written reviewer keys", () => {
		const path = fixtureFile({
			...FIXTURE,
			reviewer: { ...FIXTURE.reviewer, prefilter: true, note: "x" },
		});
		patchAutoPermissionsConfig(path, {
			reviewer: { provider: "openai-codex", model: "gpt-5.6-luna", reasoningEffort: "high", timeoutMs: 45_000 },
		});

		const written = read(path);
		assert.deepEqual(written.reviewer, {
			provider: "openai-codex",
			model: "gpt-5.6-luna",
			reasoningEffort: "high",
			timeoutMs: 45_000,
			prefilter: true,
			note: "x",
		});
		assert.doesNotThrow(() => loadAutoPermissionsConfig(path));
	});

	test("a fastReviewer patch preserves hand-written fastReviewer keys", () => {
		const path = fixtureFile({
			...FIXTURE,
			fastReviewer: {
				mode: "shadow",
				provider: "openai",
				model: "gpt-6-luna",
				minApprove: 0.8,
				maxFlag: 0.02,
				allShellOnly: false,
			},
		});
		patchAutoPermissionsConfig(path, {
			fastReviewer: { mode: "active", provider: "opencode", model: "jev-1.14" },
		});

		const written = read(path);
		assert.deepEqual(written.fastReviewer, {
			mode: "active",
			provider: "opencode",
			model: "jev-1.14",
			minApprove: 0.8,
			maxFlag: 0.02,
			allShellOnly: false,
		});
		assert.doesNotThrow(() => loadAutoPermissionsConfig(path));
	});

	test("round-trips through the loader", () => {
		const path = fixtureFile();
		patchAutoPermissionsConfig(path, {
			enabled: false,
			reviewer: { provider: "openai-codex", model: "gpt-5.6-luna", reasoningEffort: "xhigh", timeoutMs: 120_000 },
		});

		const config = loadAutoPermissionsConfig(path);
		assert.equal(config.enabled, false);
		assert.deepEqual(config.reviewer, {
			provider: "openai-codex",
			model: "gpt-5.6-luna",
			reasoningEffort: "xhigh",
			timeoutMs: 120_000,
		});
		assert.equal(config.rules.length, FIXTURE.rules.length);
		assert.equal(config.rules[0]?.label, "rm");
		assert.deepEqual(config.systemPromptSource, { kind: "file", path: join(path, "..", "system-prompt.md") });
	});
});
