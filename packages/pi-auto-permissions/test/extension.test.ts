/**
 * The `tool_call` decision pipeline, driven through a mock `ExtensionAPI`.
 *
 * Every other test in this package covers one pure module. This one covers the
 * wiring in `index.ts`: which gate wins when several match, when the guardian
 * is called at all, what the agent is told, what lands on `pi.events` and in
 * the denial log, and which review-display states the user sees on the way.
 *
 * The guardian is scripted through `ctx.modelRegistry.runtime.completeSimple`
 * (the seam `guardian-transport.ts` resolves), the config lives in a temp file
 * named by `PI_AUTO_PERMISSIONS_CONFIG`, and approval prompts are answered by
 * driving the real `OptionSelector` the extension renders through
 * `ctx.ui.custom`.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createExtensionRuntime, ExtensionRunner, getAgentDir, initTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import autoPermissionsExtension from "../index.ts";
import { builtinTool, createCustomSelectorHarness, createMockContext, createMockPi } from "../../../test/support/mock-pi.ts";

type EventHandler = (...args: unknown[]) => unknown;

type BlockResult = { block: true; reason: string } | undefined;

interface DeniedEvent {
	tool: string;
	command: string;
	gate: string;
	group: string;
	verdict: "revise" | "block";
	reason: string;
	decisionSource: string;
	reviseFirst?: true;
}

interface DenialLine {
	tool: string;
	gate: { label: string; group: string };
	command: string;
	verdict: string;
	reason: string;
	decisionSource: string;
	reviseFirst?: true;
}

/** One dispatch through the guardian transport seam. */
interface GuardianCall {
	model: { provider: string; id: string };
	request: { systemPrompt: string; messages: Array<{ content: Array<{ text?: string }> }> };
	options: { sessionId: string; reasoning: string; signal?: AbortSignal };
	/** The envelope text of the last user message — what the reviewer is asked about. */
	envelope: string;
}

type GuardianScript = (call: GuardianCall, index: number) => unknown;

/** One `ctx.ui.setWidget` call, decoded back into the state the user sees. */
interface Display {
	state: string;
	detail?: string;
}

// The pi-tui components the settings and approval dialogs render read the
// global theme rather than the one they are handed.
initTheme();

const PRELOAD_CONFIG_ENV = process.env.PI_AUTO_PERMISSIONS_CONFIG;

const GUARDIAN_MODEL = { provider: "guardian", id: "reviewer-1", api: "anthropic", contextWindow: 200_000 };

const GUARDED_RULE = {
	pattern: "^git push",
	level: "guarded",
	group: "git",
	label: "Git push",
};

function verdictText(decision: "approve" | "revise" | "ask_user", reason: string): string {
	return JSON.stringify({ decision, reason });
}

function assistantResponse(text: string) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		usage: { input: 10, output: 4 },
		timestamp: Date.now(),
	};
}

/** Everything the widget renderer needs, with colour reduced to plain text. */
const PLAIN_THEME = {
	fg: (_role: string, text: string) => text,
	bold: (text: string) => text,
};

function decodeDisplay(value: unknown): Display {
	if (value === undefined) return { state: "cleared", detail: undefined };
	assert.equal(typeof value, "function", "the review widget is registered as a factory");
	const component = (value as (tui: unknown, theme: unknown) => {
		render(width: number): string[];
		dispose?(): void;
	})({ requestRender() {}, terminal: { rows: 24 } }, PLAIN_THEME);
	const lines = component.render(200);
	component.dispose?.();
	const head = lines[0] ?? "";
	const summary = head.match(/· (\d+) commands ·/u);
	if (summary) {
		const count = (pattern: RegExp) => head.match(pattern)?.[1] ?? "0";
		return {
			state: "summary",
			detail: `waiting ${count(/[✶✸✻✽] (\d+) waiting for /u)} · queued ${count(/⋯ (\d+) queued/u)} · asking ${count(/\? (\d+) waiting for your approval/u)}`,
		};
	}
	const state = head.includes("⋯ queued behind another review")
		? "queued"
		: head.includes("? waiting for your approval")
			? "ask_user"
			: /[✶✸✻✽] waiting for /u.test(head)
				? "waiting"
				: head.includes("✓ approved") || head.includes("⚡ approved")
					? "approved"
					: head.includes("↻ revision requested")
						? "revise"
						: head.includes("✗ blocked")
							? "blocked"
							: `unrecognized(${head})`;
	return { state, detail: lines[1]?.replace(/^▌ /u, "") };
}

function escapeForRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const KEY_DOWN = "\u001b[B";
const KEY_ENTER = "\r";

/** The digit hotkey whose row carries `label`, so tests answer by option text. */
function digitForLabel(rendered: readonly string[], label: string): string {
	const pattern = new RegExp(`^\\s*(?:→\\s*)?(\\d)\\.\\s+${escapeForRegExp(label)}\\s*$`, "u");
	for (const line of rendered) {
		const match = line.match(pattern);
		if (match) return match[1];
	}
	assert.fail(`no option labelled "${label}" in:\n${rendered.join("\n")}`);
}

/**
 * Answer one `OptionSelector` prompt with the harness's next queued option
 * label, recording what it rendered. Shared with the tests that install their
 * own `custom` driver for a *different* dialog and still want the approval
 * prompt answered the usual way.
 */
function answerOptionSelector(factory: unknown, harness: Harness): unknown {
	const selector = createCustomSelectorHarness(factory, 100);
	const rendered = selector.render(100);
	harness.prompts.push(rendered);
	const answer = harness.answers.shift();
	selector.handleInput(answer === undefined ? "\u001b" : digitForLabel(rendered, answer));
	return selector.result;
}

/**
 * Build the `/auto-permissions` settings dialog the way Pi would, so a test can
 * drive the real `SettingsList` (which reads pi-tui's global keybindings, so
 * raw escape sequences reach it).
 */
function buildMenuComponent(
	factory: unknown,
	done: () => void,
): { render(width: number): string[]; handleInput(data: string): void } {
	return (factory as (...args: unknown[]) => { render(width: number): string[]; handleInput(data: string): void })(
		{ requestRender() {}, terminal: { rows: 24 } },
		PLAIN_THEME,
		{ matches: () => false, getKeys: () => [] },
		done,
	);
}

/** The settings rows `buildSettingItems` produces, in order. */
const MENU_ROW = {
	enabled: 0,
	approvalMode: 1,
	reviewerModel: 2,
	thinkingLevel: 3,
	timeout: 4,
	reviewConcurrency: 5,
	fastReviewerMode: 6,
	fastReviewerModel: 7,
	systemPrompt: 8,
	recentDenials: 9,
} as const;

/** Resolve with the promise's value, or the sentinel while it is still pending. */
function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | "still pending"> {
	return Promise.race([
		promise,
		new Promise<"still pending">((resolve) => {
			const timer = setTimeout(() => resolve("still pending"), ms);
			timer.unref?.();
		}),
	]);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

interface SetupOptions {
	rules?: unknown[];
	/** Merged over the base config object before it is written. */
	config?: Record<string, unknown>;
	hasUI?: boolean;
	/** Defaults to "tui". */
	mode?: "tui" | "rpc";
	/** `ctx.ui.select`, used for prompts in RPC mode. */
	select?: (title: string, options: string[], opts?: { blockedKind?: string }) => Promise<string | undefined>;
	/** `ctx.ui.confirm`, used for prompts an RPC client renders itself. */
	confirm?: (title: string, message: string, opts?: { blockedKind?: string; signal?: AbortSignal }) => Promise<unknown>;
	projectTrusted?: boolean;
	/** Lines written to `<cwd>/.pi/trusted-ops`. */
	trustedOps?: string[];
	signal?: AbortSignal;
	completeSimple?: GuardianScript;
	/** Replaces the OptionSelector driver, for prompts that are not selectors. */
	custom?: (factory: unknown, harness: Harness) => Promise<unknown>;
}

interface Harness {
	configPath: string;
	denialLogPath: string;
	mock: ReturnType<typeof createMockPi>;
	context: ReturnType<typeof createMockContext>;
	ctx: never;
	calls: GuardianCall[];
	denied: DeniedEvent[];
	displays: Display[];
	prompts: string[][];
	/** Option labels answered, in order; a missing answer cancels the prompt. */
	answers: string[];
	branch: unknown[];
	/** What `buildContextEntries` returns: the evidence the guardian is built from. */
	contextEntries: unknown[];
	customCalls: number;
	/** The options argument of each `ctx.ui.custom()` call, in order. */
	customOptions: unknown[];
	sessionStart(): Promise<void>;
	sessionShutdown(): Promise<void>;
	toolCall(command: string, toolCallId?: string, parentToolCallId?: string): Promise<BlockResult>;
	/** Deliver a call of any other tool (edit, write, read) to `tool_call`. */
	fileToolCall(toolName: string, input: Record<string, unknown>, toolCallId?: string): Promise<BlockResult>;
	/** Deliver an assistant message to `message_end`, as Pi does before running its tool calls. */
	assistantMessage(calls: Array<{ id: string; command: string; name?: string }>): Promise<void>;
	turnEnd(): Promise<void>;
	/** Report a tool call started, as Pi does before its tool_call hook runs. */
	toolExecutionStart(toolCallId: string, parentToolCallId?: string): Promise<void>;
	/** Report a tool call finished, as Pi does when a codemode script ends. */
	toolExecutionEnd(toolCallId: string, parentToolCallId?: string): Promise<void>;
	/** Deliver a finished bash call's result to `tool_result`, returning the extension's patch. */
	toolResult(toolCallId: string, output: string): Promise<{ content: Array<{ type: string; text: string }> } | undefined>;
	settingsCommand(args?: string): Promise<void>;
	denials(): DenialLine[];
	overrideEntries(): Array<{ seq: number; overrides: Array<Record<string, unknown>> }>;
}

async function withExtension(options: SetupOptions, run: (harness: Harness) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pi-ap-config-"));
	const cwd = mkdtempSync(join(tmpdir(), "pi-ap-cwd-"));
	const configPath = join(dir, "config.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			reviewer: { provider: GUARDIAN_MODEL.provider, model: GUARDIAN_MODEL.id, timeoutMs: 30_000 },
			rules: options.rules ?? [],
			usageLog: { enabled: false },
			// The prompt mechanics are tested in careful mode; auto and afk have their own tests.
			approvalMode: "careful",
			...options.config,
		}),
	);
	if (options.trustedOps) {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "trusted-ops"), `${options.trustedOps.join("\n")}\n`);
	}
	process.env.PI_AUTO_PERMISSIONS_CONFIG = configPath;

	const calls: GuardianCall[] = [];
	const denied: DeniedEvent[] = [];
	const displays: Display[] = [];
	const prompts: string[][] = [];
	const answers: string[] = [];
	const branch: unknown[] = [];
	const contextEntries: unknown[] = [];
	const script = options.completeSimple ?? (() => assistantResponse(verdictText("approve", "scripted")));

	const mock = createMockPi({ activeTools: ["bash"], allTools: [builtinTool("bash")] });
	const harness: Harness = {
		configPath,
		denialLogPath: join(dir, "denials.jsonl"),
		mock,
		context: undefined as never,
		calls,
		denied,
		displays,
		prompts,
		answers,
		branch,
		contextEntries,
		customCalls: 0,
		customOptions: [],
		ctx: undefined as never,
		async sessionStart() {
			await mock.events.get("session_start")?.[0]?.({ reason: "startup" }, harness.ctx);
		},
		async sessionShutdown() {
			await mock.events.get("session_shutdown")?.[0]?.({}, harness.ctx);
		},
		async toolCall(command: string, toolCallId = "call-1", parentToolCallId?: string) {
			const handler = mock.events.get("tool_call")?.[0] as EventHandler | undefined;
			assert.ok(handler, "the extension registers a tool_call handler");
			return (await handler(
				{ toolName: "bash", toolCallId, input: { command }, ...(parentToolCallId ? { parentToolCallId } : {}) },
				harness.ctx,
			)) as BlockResult;
		},
		async fileToolCall(toolName: string, input: Record<string, unknown>, toolCallId = "file-1") {
			const handler = mock.events.get("tool_call")?.[0] as EventHandler | undefined;
			assert.ok(handler, "the extension registers a tool_call handler");
			return (await handler({ toolName, toolCallId, input }, harness.ctx)) as BlockResult;
		},
		async assistantMessage(calls) {
			const message = {
				role: "assistant",
				content: calls.map((call) => ({
					type: "toolCall",
					id: call.id,
					name: call.name ?? "bash",
					arguments: { command: call.command },
				})),
			};
			for (const handler of mock.events.get("message_end") ?? []) await handler({ type: "message_end", message }, harness.ctx);
		},
		async turnEnd() {
			for (const handler of mock.events.get("turn_end") ?? []) await handler({ type: "turn_end" }, harness.ctx);
		},
		async toolExecutionStart(toolCallId: string, parentToolCallId?: string) {
			for (const handler of mock.events.get("tool_execution_start") ?? []) {
				await handler(
					{ type: "tool_execution_start", toolCallId, toolName: "codemode", args: {}, ...(parentToolCallId ? { parentToolCallId } : {}) },
					harness.ctx,
				);
			}
		},
		async toolExecutionEnd(toolCallId: string, parentToolCallId?: string) {
			for (const handler of mock.events.get("tool_execution_end") ?? []) {
				await handler(
					{ type: "tool_execution_end", toolCallId, toolName: "codemode", isError: false, ...(parentToolCallId ? { parentToolCallId } : {}) },
					harness.ctx,
				);
			}
		},
		async toolResult(toolCallId: string, output: string) {
			const handler = mock.events.get("tool_result")?.[0] as EventHandler | undefined;
			assert.ok(handler, "the extension registers a tool_result handler");
			return (await handler(
				{ type: "tool_result", toolName: "bash", toolCallId, input: {}, content: [{ type: "text", text: output }], isError: false },
				harness.ctx,
			)) as { content: Array<{ type: string; text: string }> } | undefined;
		},
		async settingsCommand(args = "") {
			const command = mock.commands.get("auto-permissions");
			assert.ok(command, "the extension registers /auto-permissions");
			await command.handler(args, harness.ctx);
		},
		denials() {
			if (!existsSync(harness.denialLogPath)) return [];
			return readFileSync(harness.denialLogPath, "utf8")
				.split("\n")
				.filter((line) => line.trim())
				.map((line) => JSON.parse(line) as DenialLine);
		},
		overrideEntries() {
			return mock.entries
				.filter((entry) => entry.customType === "auto-permissions-overrides")
				.map((entry) => entry.data as { seq: number; overrides: Array<Record<string, unknown>> });
		},
	};

	const context = createMockContext({
		cwd,
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		...(options.select ? { select: options.select } : {}),
		...(options.confirm ? { confirm: options.confirm } : {}),
		models: [GUARDIAN_MODEL],
		providers: { [GUARDIAN_MODEL.provider]: { id: GUARDIAN_MODEL.provider } },
		isProjectTrusted: () => options.projectTrusted === true,
		...(options.signal ? { signal: options.signal } : {}),
		sessionManager: {
			getSessionId: () => "main-session",
			getSessionName: () => undefined,
			getBranch: () => branch,
			getEntries: () => branch,
			buildContextEntries: () => contextEntries,
		},
		completeSimple: (...args: unknown[]) => {
			const [model, request, callOptions] = args as [
				GuardianCall["model"],
				GuardianCall["request"],
				GuardianCall["options"],
			];
			const lastMessage = request.messages[request.messages.length - 1];
			const call: GuardianCall = {
				model,
				request,
				options: callOptions,
				envelope: lastMessage?.content?.map((part) => part.text ?? "").join("\n") ?? "",
			};
			calls.push(call);
			return script(call, calls.length - 1);
		},
		custom: async (factory: unknown, customOptions?: unknown) => {
			harness.customCalls += 1;
			harness.customOptions.push(customOptions);
			if (options.custom) return options.custom(factory, harness);
			return answerOptionSelector(factory, harness);
		},
	});
	harness.context = context;
	harness.ctx = context.ctx;

	// Record the sequence of review-display states: the widget factory holds the
	// state in a closure, so it is decoded by rendering it here rather than kept
	// as a parallel copy that could drift from what the user sees.
	const ui = (context.ctx as unknown as {
		ui: { setWidget: (key: string, value: unknown, opts?: unknown) => void };
	}).ui;
	const setWidget = ui.setWidget.bind(ui);
	ui.setWidget = (key: string, value: unknown, opts?: unknown) => {
		displays.push(decodeDisplay(value));
		setWidget(key, value, opts);
	};

	mock.eventBus.on("auto-permissions:denied", (data) => denied.push(data as DeniedEvent));
	autoPermissionsExtension(mock.pi);

	try {
		await run(harness);
	} finally {
		await harness.sessionShutdown();
		if (PRELOAD_CONFIG_ENV === undefined) delete process.env.PI_AUTO_PERMISSIONS_CONFIG;
		else process.env.PI_AUTO_PERMISSIONS_CONFIG = PRELOAD_CONFIG_ENV;
		rmSync(dir, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
}

test("1 · a command no rule matches runs without calling the reviewer", async () => {
	await withExtension({ rules: [GUARDED_RULE] }, async (harness) => {
		await harness.sessionStart();

		assert.equal(await harness.toolCall("echo hello"), undefined);
		assert.deepEqual(harness.calls, [], "no rule matched, so nothing was reviewed");
		assert.deepEqual(harness.denied, []);
		assert.deepEqual(harness.denials(), []);
		assert.deepEqual(harness.displays, []);
	});
});

test("2 · a deny rule wins over a guarded rule that matched earlier in config order", async () => {
	const rules = [
		{ pattern: "danger", level: "guarded", group: "first", label: "Guarded first" },
		{ pattern: "danger", level: "deny", group: "third", label: "Deny last", message: "Never run this." },
	];
	await withExtension({ rules }, async (harness) => {
		await harness.sessionStart();

		const result = await harness.toolCall("echo danger");
		assert.ok(result?.block);
		assert.match(result.reason, /^Blocked by policy: Deny last/u);
		assert.match(result.reason, /Never run this\./u);
		assert.match(result.reason, /This is a deny rule/u);
		assert.deepEqual(harness.calls, [], "a deny rule never reaches the guardian");
		assert.equal(harness.denied.length, 1);
		assert.equal(harness.denied[0].decisionSource, "deny");
		assert.equal(harness.denied[0].gate, "Deny last");
		assert.equal(harness.denied[0].verdict, "block");
		const denials = harness.denials();
		assert.equal(denials.length, 1);
		assert.equal(denials[0].decisionSource, "deny");
		assert.equal(denials[0].gate.label, "Deny last");
		assert.equal(denials[0].reason, "Never run this.");
	});
});

test("2b · a deny match in a multi-line command goes to the guardian, which can approve it", async () => {
	const rules = [{ pattern: "danger", level: "deny", group: "third", label: "Deny last", message: "Never run this." }];
	await withExtension(
		{ rules, completeSimple: () => assistantResponse(verdictText("approve", "the match spans two separate commands")) },
		async (harness) => {
			await harness.sessionStart();
			assert.equal(await harness.toolCall("echo safe\necho danger-zone-docs"), undefined, "approved by the guardian");
			assert.equal(harness.calls.length, 1, "reviewed under the deny rule's gate");
			assert.match(JSON.stringify(harness.calls[0]), /Deny last/u);
			assert.ok((await harness.toolCall("echo danger"))?.block, "the same rule on one line stays a hard deny");
			assert.equal(harness.calls.length, 1);
		},
	);
});

test("3 · a legacy convention rule blocks as deny without review, and trusted-ops cannot lift it", async () => {
	const rules = [{
		pattern: "^npm install",
		level: "convention",
		group: "npm",
		label: "Package install",
		message: "Use npm ci in this repository.",
	}];
	await withExtension({ rules, trustedOps: ["npm"], projectTrusted: true }, async (harness) => {
		await harness.sessionStart();

		const blocked = await harness.toolCall("npm install left-pad");
		assert.ok(blocked?.block);
		assert.match(blocked.reason, /^Blocked by policy: Package install/u);
		assert.match(blocked.reason, /This is a deny rule/u);
		assert.equal(harness.denied.length, 1);
		assert.equal(harness.denied[0].decisionSource, "deny");
		assert.deepEqual(harness.calls, [], "a legacy convention rule never reaches the guardian");
		assert.deepEqual(harness.mock.setActiveToolsCalls, []);
		assert.equal(harness.mock.tools.some((tool) => tool.name === "request_override"), false);
	});
});

test("4 · a guarded command the guardian approves runs, after exactly one review carrying the gate label", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(verdictText("approve", "the user asked for this push")),
		},
		async (harness) => {
			await harness.sessionStart();

			assert.equal(await harness.toolCall("git push origin main"), undefined);
			assert.equal(harness.calls.length, 1);
			assert.match(harness.calls[0].envelope, /"gate": "Git push"/u);
			assert.match(harness.calls[0].envelope, /"group": "git"/u);
			assert.match(harness.calls[0].envelope, /git push origin main/u);
			assert.deepEqual(harness.denied, []);
			assert.deepEqual(harness.denials(), []);
			assert.deepEqual(harness.displays, [
				{ state: "waiting", detail: undefined },
				{ state: "approved", detail: "the user asked for this push" },
			]);
		},
	);
});

test("5 · a revise verdict blocks with the reviewer's reason and a guardian decision source", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(verdictText("revise", "push to a branch, not main")),
		},
		async (harness) => {
			await harness.sessionStart();

			const result = await harness.toolCall("git push origin main");
			assert.ok(result?.block);
			assert.match(result.reason, /^Auto Permissions requested revision: push to a branch, not main/u);
			assert.match(result.reason, /Revise the command and try again\./u);
			assert.equal(harness.customCalls, 0, "a revise verdict never opens a prompt");
			assert.equal(harness.denied.length, 1);
			assert.equal(harness.denied[0].decisionSource, "guardian");
			assert.equal(harness.denied[0].verdict, "revise");
			assert.equal(harness.denied[0].reason, "push to a branch, not main");
			assert.equal(harness.denied[0].reviseFirst, undefined, "a guardian's own revise is not revise-first");
			assert.equal(harness.denials()[0].decisionSource, "guardian");
			assert.equal(harness.denials()[0].reviseFirst, undefined);
			assert.deepEqual(harness.displays.map((display) => display.state), ["waiting", "revise"]);
		},
	);
});

test("6 · an ask_user verdict with no interactive user blocks and says so", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			hasUI: false,
			completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
		},
		async (harness) => {
			await harness.sessionStart();

			const result = await harness.toolCall("git push --force origin main");
			assert.ok(result?.block);
			assert.match(result.reason, /^Git push requires user approval: force push rewrites history/u);
			assert.match(result.reason, /This session has no interactive user to ask\./u);
			assert.equal(harness.customCalls, 0);
			assert.equal(harness.denied.length, 1);
			assert.equal(harness.denied[0].decisionSource, "guardian");
			assert.equal(harness.denied[0].verdict, "block");
			assert.equal(harness.denials()[0].reason, "force push rewrites history");
		},
	);
});

test("7 · an ask_user verdict prompts: Allow runs the command and records an override, Block stops it", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
		},
		async (harness) => {
			await harness.sessionStart();

			harness.answers.push("Allow");
			assert.equal(await harness.toolCall("git push --force origin main", "call-1"), undefined);
			assert.equal(harness.customCalls, 1);
			assert.deepEqual(
				harness.customOptions[0],
				{ blocked: { kind: "permission", message: "Git push — Auto Permissions needs approval" } },
				"the prompt reports pi as blocked (OSC 7501), so herdr-core and the Herdr app show it needs the user",
			);
			assert.match(harness.prompts[0].join("\n"), /Git push — Auto Permissions needs approval/u);
			assert.match(harness.prompts[0].join("\n"), /force push rewrites history/u);
			assert.equal(harness.denied.length, 0, "an allowed command is not a denial");
			const afterAllow = harness.overrideEntries();
			assert.equal(afterAllow.length, 1);
			assert.deepEqual(
				afterAllow[0].overrides.map((override) => [override.command, override.choice]),
				[["git push --force origin main", "allow"]],
			);
			// The approval dialog stands in for the widget row while it is open.
			assert.deepEqual(harness.displays.map((display) => display.state), ["waiting", "cleared", "approved"]);

			harness.answers.push("Block");
			const blocked = await harness.toolCall("git push --force origin release", "call-2");
			assert.deepEqual(blocked, { block: true, reason: "Blocked by user" });
			assert.equal(harness.denied.length, 1);
			assert.equal(harness.denied[0].decisionSource, "user");
			assert.equal(harness.denied[0].reason, "force push rewrites history");
			assert.equal(harness.denials()[0].decisionSource, "user");
			assert.equal(harness.overrideEntries().length, 2, "the block is recorded as override evidence too");
		},
	);
});

test("8 · reviewAllShell reviews an unmatched command under the generic gate, unless the project trusts that group", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { reviewAllShell: true },
			completeSimple: () => assistantResponse(verdictText("approve", "harmless")),
		},
		async (harness) => {
			await harness.sessionStart();

			assert.equal(await harness.toolCall("echo hello"), undefined);
			assert.equal(harness.calls.length, 1);
			assert.match(harness.calls[0].envelope, /"gate": "shell command"/u);
			assert.match(harness.calls[0].envelope, /"group": "all-shell"/u);
		},
	);

	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { reviewAllShell: true },
			projectTrusted: true,
			trustedOps: ["all-shell"],
			completeSimple: () => assistantResponse(verdictText("approve", "harmless")),
		},
		async (harness) => {
			await harness.sessionStart();

			assert.equal(await harness.toolCall("echo hello"), undefined);
			assert.deepEqual(harness.calls, [], "a trusted all-shell group is not re-captured by the blanket gate");
			assert.deepEqual(harness.displays, []);
		},
	);
});

test("10 · a reviewer that throws asks the user", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => {
				throw new Error("reviewer offline");
			},
		},
		async (harness) => {
			await harness.sessionStart();

			harness.answers.push("Block");
			const result = await harness.toolCall("git push origin main");
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(harness.customCalls, 1);
			assert.match(harness.prompts[0].join("\n"), /Automatic review failed: reviewer offline/u);
			assert.equal(harness.denied.length, 1);
			assert.equal(harness.denied[0].decisionSource, "review_failure");
			assert.match(harness.denied[0].reason, /^Automatic review failed: reviewer offline/u);
			assert.equal(harness.denials()[0].decisionSource, "review_failure");
			assert.deepEqual(harness.displays.map((display) => display.state), ["waiting", "cleared", "blocked"]);
		},
	);
});

test("11 · a turn aborted while the reviewer is answering is cancelled, not denied", async () => {
	const controller = new AbortController();
	await withExtension(
		{
			rules: [GUARDED_RULE],
			signal: controller.signal,
			// The verdict arrives, but the turn was abandoned while it was in
			// flight: the post-await cancellation check must discard it.
			completeSimple: () => {
				controller.abort();
				return assistantResponse(verdictText("approve", "too late"));
			},
		},
		async (harness) => {
			await harness.sessionStart();

			const result = await harness.toolCall("git push origin main");
			assert.deepEqual(result, { block: true, reason: "Auto Permissions review cancelled" });
			assert.equal(harness.calls.length, 1);
			assert.deepEqual(harness.denied, [], "a cancelled review is not a denial");
			assert.deepEqual(harness.denials(), []);
			assert.equal(existsSync(harness.denialLogPath), false);
			assert.deepEqual(harness.displays.map((display) => display.state), ["waiting", "cleared"]);
		},
	);
});

test("12 · with reviewConcurrency 1, a second guarded command waits queued and is reviewed after the first", async () => {
	let releaseFirst: (() => void) | undefined;
	let firstCalled: (() => void) | undefined;
	const firstReached = new Promise<void>((resolve) => {
		firstCalled = resolve;
	});
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { reviewConcurrency: 1 },
			completeSimple: (_call, index) => {
				const response = assistantResponse(verdictText("approve", `ok ${index}`));
				if (index > 0) return response;
				return new Promise((resolve) => {
					releaseFirst = () => resolve(response);
					firstCalled?.();
				});
			},
		},
		async (harness) => {
			await harness.sessionStart();

			const first = harness.toolCall("git push origin main", "call-1");
			await firstReached;
			const second = harness.toolCall("git push origin dev", "call-2");
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(harness.calls.length, 1, "the second review waits for the only slot");
			assert.deepEqual(harness.displays, [
				{ state: "waiting", detail: undefined },
				{ state: "summary", detail: "waiting 1 · queued 1 · asking 0" },
			]);
			releaseFirst?.();

			assert.equal(await first, undefined);
			assert.equal(await second, undefined);
			assert.equal(harness.calls.length, 2, "the limiter serializes the reviews, it does not drop one");
			assert.deepEqual(harness.displays.at(-1), { state: "approved", detail: "ok 1" });
		},
	);
});

test("13 · a legacy reviewer.prefilter key is ignored", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: {
				reviewer: {
					provider: GUARDIAN_MODEL.provider,
					model: GUARDIAN_MODEL.id,
					timeoutMs: 30_000,
					prefilter: true,
				},
			},
			completeSimple: () => assistantResponse(verdictText("approve", "reviewed in full")),
		},
		async (harness) => {
			await harness.sessionStart();

			assert.equal(await harness.toolCall("git push origin main"), undefined);
			assert.equal(harness.calls.length, 1, "exactly one full review, no prefilter pass");
			assert.doesNotMatch(harness.calls[0].envelope, /PREFILTER MODE/u);
			assert.equal(harness.calls[0].options.reasoning, "low");
		},
	);
});

test("14 · session_shutdown then session_start discards the lineage and restores the session's decisions", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(verdictText("approve", "fine")),
		},
		async (harness) => {
			await harness.sessionStart();

			assert.equal(await harness.toolCall("git push origin main", "call-1"), undefined);
			assert.equal(await harness.toolCall("git push origin dev", "call-2"), undefined);
			const lineageSessionId = harness.calls[0].options.sessionId;
			assert.equal(
				harness.calls[1].options.sessionId,
				lineageSessionId,
				"a second review inside one session continues the same reviewer conversation",
			);

			await harness.sessionShutdown();
			harness.branch.push({
				type: "custom",
				customType: "auto-permissions-overrides",
				data: {
					seq: 4,
					overrides: [
						{
							seq: 3,
							gateLabel: "Git push",
							command: "git push --force origin main",
							reviewerReason: "force push rewrites history",
							choice: "allow",
						},
					],
				},
			});
			await harness.sessionStart();

			assert.equal(await harness.toolCall("git push origin main", "call-3"), undefined);
			assert.notEqual(
				harness.calls[2].options.sessionId,
				lineageSessionId,
				"the reviewer lineage does not survive a session boundary",
			);
			assert.match(
				harness.calls[2].envelope,
				/USER \(permission override\): allowed gated command \\"git push --force origin main\\"/u,
			);
			assert.deepEqual(harness.denied, []);
		},
	);
});

/**
 * Stage A2: the surface the cases above do not reach — the
 * `/auto-permissions` command.
 */

const SETUP_HANDOFF = "Use the auto-permissions-setup skill to set up my Auto Permissions policy.";

test("17 · /auto-permissions refuses to open over an invalid config, opens over a valid one, and hands setup to the skill", async () => {
	await withExtension({ rules: [GUARDED_RULE] }, async (harness) => {
		await harness.sessionStart();
		writeFileSync(harness.configPath, "{ not json");

		await harness.settingsCommand();
		assert.equal(harness.customCalls, 0, "a config we cannot validate is never opened for editing");
		const notification = harness.context.notifications.at(-1);
		assert.equal(notification?.level, "warning");
		assert.match(notification?.message ?? "", /^Auto Permissions config error: /u);
		assert.match(notification?.message ?? "", /\u2014 fix .*config\.json first$/u);
	});

	await withExtension(
		{
			rules: [GUARDED_RULE],
			custom: async (factory) => {
				// Build the menu the way Pi would, then close it immediately.
				(factory as (...args: unknown[]) => unknown)(
					{ requestRender() {}, terminal: { rows: 24 } },
					PLAIN_THEME,
					{ matches: () => false, getKeys: () => [] },
					() => {},
				);
				return undefined;
			},
		},
		async (harness) => {
			await harness.sessionStart();
			const before = readFileSync(harness.configPath, "utf8");

			await harness.settingsCommand();
			assert.equal(harness.customCalls, 1);
			assert.deepEqual(harness.context.notifications, []);
			assert.equal(readFileSync(harness.configPath, "utf8"), before, "opening the menu writes nothing");
		},
	);

	await withExtension({ rules: [GUARDED_RULE] }, async (harness) => {
		await harness.sessionStart();

		await harness.settingsCommand("setup");
		assert.equal(harness.customCalls, 0);
		assert.deepEqual(
			harness.mock.sentUserMessages.map((sent) => sent.text),
			[SETUP_HANDOFF],
		);
	});
});

test("18b · marking a denial wrong logs feedback and allows nothing", async () => {
	let settingsPhase = false;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
			custom: async (factory, harness) => {
				if (!settingsPhase) return answerOptionSelector(factory, harness);
				const menu = buildMenuComponent(factory, () => {});
				for (let row = 0; row < MENU_ROW.recentDenials; row += 1) menu.handleInput(KEY_DOWN);
				menu.handleInput(KEY_ENTER);
				menu.handleInput(KEY_ENTER);
				menu.handleInput(KEY_DOWN);
				menu.handleInput(KEY_ENTER);
				assert.match(menu.render(200).join("\n"), /marked wrong · /u, "back on the list, marked");
				menu.handleInput(KEY_ENTER);
				assert.ok(!menu.render(200).join("\n").includes("Mark as wrong"), "offered once");
				return undefined;
			},
		},
		async (harness) => {
			await harness.sessionStart();
			harness.answers.push("Block");
			await harness.toolCall("git push --force origin main", "call-1");
			const overrides = harness.overrideEntries().length;
			settingsPhase = true;
			await harness.settingsCommand();
			assert.equal(harness.overrideEntries().length, overrides);
			assert.equal(harness.mock.sentUserMessages.length, 0);
			const rows = readFileSync(harness.denialLogPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
			assert.deepEqual([rows.length, rows[1].feedback, rows[1].denialId], [2, "wrong", rows[0].id]);
		},
	);
});

test("18 · allow on retry closes the settings dialog before it dispatches the retry", async () => {
	const timeline: string[] = [];
	let settingsPhase = false;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
			custom: async (factory, harness) => {
				if (!settingsPhase) {
					timeline.push("approval prompt");
					return answerOptionSelector(factory, harness);
				}
				settingsPhase = false;
				const menu = buildMenuComponent(factory, () => timeline.push("settings dialog closed"));
				for (let row = 0; row < MENU_ROW.recentDenials; row += 1) menu.handleInput(KEY_DOWN);
				menu.handleInput(KEY_ENTER);
				assert.match(menu.render(100).join("\n"), /Recent denials/u);
				menu.handleInput(KEY_ENTER);
				assert.match(menu.render(100).join("\n"), /Denied: +git push --force origin main/u);
				menu.handleInput(KEY_ENTER);
				return undefined;
			},
		},
		async (harness) => {
			await harness.sessionStart();

			// A denial to allow on retry, produced the way the canary produced it:
			// a guarded command the user blocked at the prompt.
			harness.answers.push("Block");
			assert.deepEqual(await harness.toolCall("git push --force origin main", "call-1"), {
				block: true,
				reason: "Blocked by user",
			});
			assert.equal(harness.denials().length, 1);

			// Only the retry sequence is being ordered, so start the log here.
			timeline.length = 0;
			const rawPi = harness.mock.rawPi;
			const sendUserMessage = rawPi.sendUserMessage.bind(rawPi);
			rawPi.sendUserMessage = (text: string, messageOptions?: unknown) => {
				timeline.push("retry message");
				sendUserMessage(text, messageOptions);
			};

			settingsPhase = true;
			harness.answers.push("Allow");
			await harness.settingsCommand();
			assert.deepEqual(
				harness.overrideEntries().at(-1)?.overrides.map((override) => [override.command, override.choice]),
				[
					["git push --force origin main", "block"],
					["git push --force origin main", "allow"],
				],
				"the retry override is recorded alongside the block it overrides",
			);

			await harness.toolCall("git push --force origin main", "call-2");

			assert.deepEqual(
				timeline,
				["settings dialog closed", "retry message", "approval prompt"],
				"the retry must not be dispatched into a session that still has the settings dialog open",
			);
			assert.equal(
				harness.customCalls,
				3,
				"the block prompt, the settings dialog and the retry prompt — never two dialogs at once",
			);
			assert.deepEqual(
				harness.mock.sentUserMessages.map((sent) => sent.text),
				[
					"Auto Permissions: I reviewed the denied command in /auto-permissions and allowed it on retry:\n\n  git push --force origin main\n\nYou may run this exact command again; a session override now authorizes it.",
				],
			);
			assert.equal(
				harness.context.notifications.at(-1)?.message,
				"Override added for the exact command; the agent may retry it.",
			);
		},
	);
});

test("19 · aborting the lifecycle or the turn releases a command waiting in the review queue", async () => {
	for (const abortWith of ["lifecycle", "turn"] as const) {
		const controller = new AbortController();
		let releaseFirst: (() => void) | undefined;
		let firstCalled: (() => void) | undefined;
		const firstReached = new Promise<void>((resolve) => {
			firstCalled = resolve;
		});
		await withExtension(
			{
				rules: [GUARDED_RULE],
				config: { reviewConcurrency: 1 },
				signal: controller.signal,
				completeSimple: (_call, index) => {
					const response = assistantResponse(verdictText("approve", "fine"));
					if (index > 0) return response;
					return new Promise((resolve) => {
						releaseFirst = () => resolve(response);
						firstCalled?.();
					});
				},
			},
			async (harness) => {
				await harness.sessionStart();

				const first = harness.toolCall("git push origin main", "call-1");
				await firstReached;
				const second = harness.toolCall("git push origin dev", "call-2");

				if (abortWith === "lifecycle") await harness.sessionShutdown();
				else controller.abort();

				assert.deepEqual(
					await settledWithin(second, 250),
					{ block: true, reason: "Auto Permissions review cancelled" },
					`the ${abortWith} signal must release the queued command instead of stranding it`,
				);
				assert.equal(harness.calls.length, 1, "a released queue waiter never reaches the guardian");
				assert.deepEqual(harness.denied, [], "a cancelled review is not a denial");
				assert.deepEqual(harness.denials(), []);

				releaseFirst?.();
				assert.deepEqual(await first, { block: true, reason: "Auto Permissions review cancelled" });
			},
		);
	}
});

test("20 · aborting the lifecycle or the turn releases an open approval prompt", async () => {
	for (const abortWith of ["lifecycle", "turn"] as const) {
		const controller = new AbortController();
		let promptReleased = false;
		await withExtension(
			{
				rules: [GUARDED_RULE],
				// Present but never aborted in the lifecycle case, so `promptSignal`
				// is a composite in both and each run pins one of its members.
				signal: controller.signal,
				completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
				custom: async (factory, harness) => {
					const selector = createCustomSelectorHarness(factory, 100);
					void selector.resultPromise.then(() => {
						promptReleased = true;
					});
					if (abortWith === "lifecycle") await harness.sessionShutdown();
					else controller.abort();
					await Promise.resolve();
					return selector.result;
				},
			},
			async (harness) => {
				await harness.sessionStart();

				const result = await harness.toolCall("git push --force origin main");
				assert.ok(
					promptReleased,
					`the ${abortWith} signal must release the approval prompt instead of leaving the turn hung`,
				);
				assert.deepEqual(result, { block: true, reason: "Auto Permissions review cancelled" });
				assert.deepEqual(harness.denied, [], "an abandoned prompt is not a user block");
				assert.deepEqual(harness.denials(), []);
				if (abortWith === "turn") {
					assert.equal(harness.displays.at(-1)?.state, "cleared", "the widget goes with the cancelled turn");
				}
			},
		);
	}
});

test("21 · the review widget clears itself after ui.resultDisplayMs, and a shutdown cancels that timer", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { ui: { resultDisplayMs: 60 } },
			completeSimple: () => assistantResponse(verdictText("approve", "fine")),
		},
		async (harness) => {
			await harness.sessionStart();

			assert.equal(await harness.toolCall("git push origin main"), undefined);
			assert.deepEqual(
				harness.displays.map((display) => display.state),
				["waiting", "approved"],
				"settling shows the result; the clear is the timer's job",
			);

			await waitFor(() => harness.displays.at(-1)?.state === "cleared");
			assert.deepEqual(harness.displays.map((display) => display.state), ["waiting", "approved", "cleared"]);
		},
	);

	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { ui: { resultDisplayMs: 60 } },
			completeSimple: () => assistantResponse(verdictText("approve", "fine")),
		},
		async (harness) => {
			await harness.sessionStart();

			assert.equal(await harness.toolCall("git push origin main"), undefined);
			await harness.sessionShutdown();
			assert.deepEqual(harness.displays.map((display) => display.state), ["waiting", "approved", "cleared"]);

			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.deepEqual(
				harness.displays.map((display) => display.state),
				["waiting", "approved", "cleared"],
				"the pending auto-clear went with the session; nothing writes the widget afterwards",
			);
		},
	);
});

test("22 · the settings menu reverts a failed save", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			custom: async (factory, harness) => {
				const pristine = readFileSync(harness.configPath, "utf8");
				const menu = buildMenuComponent(factory, () => {});
				// The file becomes unparsable underneath the open menu, so the
				// writer refuses rather than clobbering it.
				writeFileSync(harness.configPath, "{ not json");
				menu.handleInput(KEY_ENTER); // Enabled: on -> off, save fails
				writeFileSync(harness.configPath, pristine);
				for (let row = MENU_ROW.enabled; row < MENU_ROW.thinkingLevel; row += 1) menu.handleInput(KEY_DOWN);
				menu.handleInput(KEY_ENTER); // Thinking level: low -> medium, save succeeds
				return undefined;
			},
		},
		async (harness) => {
			await harness.sessionStart();
			await harness.settingsCommand();

			const warning = harness.context.notifications.find((notification) =>
				notification.message.startsWith("Could not save Auto Permissions settings:"),
			);
			assert.equal(warning?.level, "warning");

			const saved = JSON.parse(readFileSync(harness.configPath, "utf8"));
			assert.equal(saved.reviewer.reasoningEffort, "medium", "the second edit was saved");
			assert.equal(
				saved.enabled,
				undefined,
				"the failed edit was reverted: a still-disabled `settings` would have written enabled: false",
			);
		},
	);
});

test("22b · the settings menu sets parallel reviews, and setting the default back removes the key", async () => {
	const saved: unknown[] = [];
	await withExtension(
		{
			rules: [GUARDED_RULE],
			custom: async (factory, harness) => {
				const menu = buildMenuComponent(factory, () => {});
				for (let row = MENU_ROW.enabled; row < MENU_ROW.reviewConcurrency; row += 1) menu.handleInput(KEY_DOWN);
				// 4 -> 8 -> 16 -> 1 -> 2 -> 4
				for (let step = 0; step < 5; step += 1) {
					menu.handleInput(KEY_ENTER);
					saved.push(JSON.parse(readFileSync(harness.configPath, "utf8")).reviewConcurrency);
				}
				return undefined;
			},
		},
		async (harness) => {
			await harness.sessionStart();
			await harness.settingsCommand();

			assert.deepEqual(saved, [8, 16, 1, 2, undefined]);
			assert.deepEqual(harness.context.notifications.filter((notification) => notification.level === "warning"), []);
		},
	);
});

test("22c · the settings menu sets the approval mode for every session and drops this session's override", async () => {
	const saved: unknown[] = [];
	const statuses: unknown[] = [];
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(verdictText("ask_user", "pushing to main is block-listed")),
			custom: async (factory, harness) => {
				if (harness.customCalls > 1) return answerOptionSelector(factory, harness);
				const menu = buildMenuComponent(factory, () => {});
				for (let row = MENU_ROW.enabled; row < MENU_ROW.approvalMode; row += 1) menu.handleInput(KEY_DOWN);
				// The harness config pins careful: careful -> afk -> auto -> careful
				for (let step = 0; step < 3; step += 1) {
					menu.handleInput(KEY_ENTER);
					saved.push(JSON.parse(readFileSync(harness.configPath, "utf8")).approvalMode);
					statuses.push(harness.context.statuses.get("auto-permissions-mode"));
				}
				return undefined;
			},
		},
		async (harness) => {
			await harness.sessionStart();
			await harness.settingsCommand("afk");
			await harness.settingsCommand();

			assert.deepEqual(saved, ["afk", undefined, "careful"], "auto is the default, so it removes the key");
			assert.deepEqual(statuses, ["permissions: afk", undefined, "permissions: careful"]);
			// The menu left the config at careful; the /auto-permissions afk override is gone.
			harness.answers.push("Block");
			assert.equal((await harness.toolCall("git push origin main", "menu-careful"))?.reason, "Blocked by user");
			assert.equal(harness.customCalls, 2, "the menu, then careful's immediate prompt");

			// Another session's menu switches the config to afk: this session's status follows at its next prompt.
			const config = JSON.parse(readFileSync(harness.configPath, "utf8"));
			writeFileSync(harness.configPath, `${JSON.stringify({ ...config, approvalMode: "afk" }, null, 2)}\n`);
			const handler = harness.mock.events.get("before_agent_start")![0] as EventHandler;
			await handler({ type: "before_agent_start", prompt: "task", systemPrompt: "BASE", systemPromptOptions: { contextFiles: [], sections: {} } }, harness.ctx);
			assert.equal(harness.context.statuses.get("auto-permissions-mode"), "permissions: afk");
		},
	);
});

/**
 * Parallel reviews: guardian calls overlap up to `reviewConcurrency`, while
 * verdicts are applied, and the user asked, one command at a time.
 */

/** The action under review, without the evidence that may quote other commands. */
function proposedAction(call: GuardianCall): string {
	return call.envelope.split("<LATEST_PROPOSED_ACTION>")[1] ?? "";
}

test("23 · guarded commands pending together are reviewed at once, and the next review continues the lineage one of them committed", async () => {
	const releases: Array<() => void> = [];
	let secondReached: (() => void) | undefined;
	const bothInFlight = new Promise<void>((resolve) => {
		secondReached = resolve;
	});
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: (_call, index) => {
				const response = assistantResponse(verdictText("approve", `ok ${index}`));
				if (index === 0 || index >= 3) return response;
				if (index === 2) secondReached?.();
				return new Promise((resolve) => releases.push(() => resolve(response)));
			},
		},
		async (harness) => {
			await harness.sessionStart();
			assert.equal(await harness.toolCall("git push origin seed", "call-0"), undefined);

			const first = harness.toolCall("git push origin main", "call-1");
			const second = harness.toolCall("git push origin dev", "call-2");
			assert.notEqual(await settledWithin(bothInFlight, 1000), "still pending", "the second review does not wait for the first");
			assert.deepEqual(harness.displays.at(-1), { state: "summary", detail: "waiting 2 · queued 0 · asking 0" });
			for (const release of releases) release();

			assert.equal(await first, undefined);
			assert.equal(await second, undefined);
			assert.equal(await harness.toolCall("git push origin feature", "call-3"), undefined);
			assert.equal(harness.calls.length, 4);
			const seedSession = harness.calls[0].options.sessionId;
			for (const call of harness.calls.slice(1)) {
				assert.equal(call.options.sessionId, seedSession, "every review extends the one lineage");
				assert.match(call.envelope, /<EVIDENCE mode="delta">/u);
			}
			assert.equal(
				harness.calls[3].request.messages.length,
				5,
				"exactly one of the concurrent exchanges was kept, and the next review built on it",
			);
		},
	);
});

test("23b · with no lineage yet, concurrent reviews wait for one cold build and extend it", async () => {
	let releaseBuild: (() => void) | undefined;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: (_call, index) => {
				const response = assistantResponse(verdictText("approve", `ok ${index}`));
				if (index > 0) return response;
				return new Promise((resolve) => {
					releaseBuild = () => resolve(response);
				});
			},
		},
		async (harness) => {
			await harness.sessionStart();

			const results = [
				harness.toolCall("git push origin a", "call-1"),
				harness.toolCall("git push origin b", "call-2"),
				harness.toolCall("git push origin c", "call-3"),
			];
			await waitFor(() => releaseBuild !== undefined);
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(harness.calls.length, 1, "the others wait for the build instead of starting cold");
			releaseBuild?.();

			for (const result of await Promise.all(results)) assert.equal(result, undefined);
			assert.equal(harness.calls.length, 3);
			assert.match(harness.calls[0].envelope, /<EVIDENCE mode="full">/u);
			for (const call of harness.calls.slice(1)) {
				assert.match(call.envelope, /<EVIDENCE mode="delta">/u);
				assert.equal(call.options.sessionId, harness.calls[0].options.sessionId);
			}
		},
	);
});

test("23c · when the cold build fails, the reviews waiting on it go ahead instead of queuing behind each other", async () => {
	let failBuild: (() => void) | undefined;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: (_call, index) => {
				if (index > 0) return assistantResponse(verdictText("approve", `ok ${index}`));
				return new Promise((_resolve, reject) => {
					failBuild = () => reject(new Error("reviewer unavailable"));
				});
			},
		},
		async (harness) => {
			await harness.sessionStart();

			harness.answers.push("Block");
			const failed = harness.toolCall("git push origin a", "call-1");
			const waiting = [
				harness.toolCall("git push origin b", "call-2"),
				harness.toolCall("git push origin c", "call-3"),
			];
			await waitFor(() => failBuild !== undefined);
			failBuild?.();

			for (const result of await Promise.all(waiting)) assert.equal(result, undefined);
			assert.deepEqual(await failed, { block: true, reason: "Blocked by user" });
			assert.equal(harness.calls.length, 3);
			assert.match(harness.calls[1].envelope, /<EVIDENCE mode="full">/u);
			assert.match(harness.calls[2].envelope, /<EVIDENCE mode="full">/u);
		},
	);
});

test("23d · a reviewer conversation past the prune size is rebuilt once, then extended again", async () => {
	const promptTokens = [130_000, 199_000, 90_000, 91_000];
	const bash = (index: number) => [
		{ id: `a${index}`, type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `b${index}`, name: "bash", arguments: { command: `step-${index}` } }] } },
		{ id: `r${index}`, type: "message", message: { role: "toolResult", toolCallId: `b${index}`, toolName: "bash", isError: false, content: [{ type: "text", text: `output-${index}` }] } },
	];
	await withExtension(
		{
			rules: [GUARDED_RULE],
			// The mock's 200K window would hit the context budget first.
			completeSimple: (_call, index) => ({
				...assistantResponse(verdictText("approve", `ok ${index}`)),
				usage: { input: promptTokens[index], output: 4 },
			}),
		},
		async (harness) => {
			(GUARDIAN_MODEL as { contextWindow: number }).contextWindow = 1_000_000;
			try {
				await harness.sessionStart();
				harness.contextEntries.push({ id: "u1", type: "message", message: { role: "user", content: "keep this constraint" } });
				for (let index = 0; index < 30; index++) harness.contextEntries.push(...bash(index));
				for (let review = 0; review < 4; review++) {
					assert.equal(await harness.toolCall(`git push origin b${review}`, `call-${review}`), undefined);
					harness.contextEntries.push(...bash(100 + review));
				}
			} finally {
				(GUARDIAN_MODEL as { contextWindow: number }).contextWindow = 200_000;
			}
			// Built at 130K, so it may grow to 195K; the second review passed that, so the third rebuilds.
			assert.deepEqual(
				harness.calls.map((call) => /<EVIDENCE mode="(\w+)">/u.exec(call.envelope)![1]),
				["full", "delta", "full", "delta"],
			);
			const rebuilt = harness.calls[2].envelope;
			assert.match(rebuilt, /keep this constraint/u);
			assert.match(rebuilt, /step-0/u, "an old call keeps its command");
			assert.ok(!rebuilt.includes("output-0\""), "and loses its output");
			assert.match(rebuilt, /output-101/u, "a recent one keeps both");
		},
	);
});

test("23e · earlier output about the command's target reaches the guardian beside the action, not as evidence", async () => {
	await withExtension({ rules: [GUARDED_RULE] }, async (harness) => {
		await harness.sessionStart();
		const filler = Array.from({ length: 200 }, (_, index) => `line ${index}`).join("\n");
		await harness.toolResult("bash-1", `${filler}\nrelease-candidate is approved for upload\n${filler}`);
		await harness.toolCall("git push origin release-candidate", "call-1");
		const { envelope } = harness.calls[0];
		const block = /<\/EVIDENCE>\n\n<RELATED_OUTPUT>\n([\s\S]*?)\n<\/RELATED_OUTPUT>\n\n<LATEST_PROPOSED_ACTION>/u.exec(envelope);
		assert.match(block![1]!, /release-candidate is approved for upload/u);

		await harness.sessionStart();
		await harness.toolCall("git push origin release-candidate", "call-2");
		assert.ok(!harness.calls[1].envelope.includes("<RELATED_OUTPUT>"), "a new session starts empty");
	});
});

test("24 · bash calls a codemode script makes are gated like model-issued ones", async () => {
	const rules = [
		GUARDED_RULE,
		{ pattern: "^rm -rf /", level: "deny", group: "delete", label: "Root delete", message: "Never." },
	];
	await withExtension(
		{ rules, completeSimple: () => assistantResponse(verdictText("approve", "scripted")) },
		async (harness) => {
			await harness.sessionStart();

			const denied = await harness.toolCall("rm -rf /", "code-1/1", "code-1");
			assert.ok(denied?.block);
			assert.match(denied.reason, /^Blocked by policy: Root delete/u);
			assert.equal(harness.calls.length, 0);

			assert.equal(await harness.toolCall("git push origin main", "code-1/2", "code-1"), undefined);
			assert.equal(harness.calls.length, 1);
			assert.match(proposedAction(harness.calls[0]), /git push origin main/u);
		},
	);
});

test("25 · a verdict that waited behind another command's prompt is reviewed again with the user's answer", async () => {
	let releaseSecond: (() => void) | undefined;
	let openPrompts = 0;
	let maxOpenPrompts = 0;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: (call, index) => {
				if (proposedAction(call).includes("--force")) {
					return assistantResponse(verdictText("ask_user", "force push rewrites history"));
				}
				const response = assistantResponse(verdictText("approve", `ok ${index}`));
				if (index !== 1) return response;
				return new Promise((resolve) => {
					releaseSecond = () => resolve(response);
				});
			},
			custom: async (factory, harness) => {
				openPrompts += 1;
				maxOpenPrompts = Math.max(maxOpenPrompts, openPrompts);
				releaseSecond?.();
				// Answer only once the second verdict is waiting for the decision slot.
				await waitFor(() =>
					harness.displays.some((display) => display.detail === "waiting 0 · queued 1 · asking 1"));
				const result = answerOptionSelector(factory, harness);
				openPrompts -= 1;
				return result;
			},
		},
		async (harness) => {
			await harness.sessionStart();

			harness.answers.push("Block");
			const forced = harness.toolCall("git push --force origin main", "call-1");
			const plain = harness.toolCall("git push origin dev", "call-2");

			assert.deepEqual(await forced, { block: true, reason: "Blocked by user" });
			assert.equal(await plain, undefined);
			assert.equal(maxOpenPrompts, 1, "never two approval prompts at once");
			assert.equal(harness.calls.length, 3, "the stale approval was reviewed again");
			assert.match(proposedAction(harness.calls[2]), /git push origin dev/u);
			assert.match(harness.calls[2].envelope, /USER \(permission override\)/u);
		},
	);
});

test("25b · a verdict still stale after its reviews is reviewed a last time holding the decision slot, so no prompt is answered meanwhile", async () => {
	let harnessRef: Harness | undefined;
	const releaseDev: Array<() => void> = [];
	const forced: Array<Promise<BlockResult>> = [];
	let devReviews = 0;
	let openPrompts = 0;
	let maxOpenPrompts = 0;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: (call) => {
				const action = proposedAction(call);
				if (action.includes("--force")) return assistantResponse(verdictText("ask_user", "force push rewrites history"));
				if (!action.includes("origin dev")) return assistantResponse(verdictText("approve", "seed"));
				devReviews += 1;
				const n = devReviews;
				// Each later review of `dev` brings another command whose prompt competes for the slot.
				if (n === 2) forced.push(harnessRef!.toolCall("git push --force origin two", "call-two"));
				if (n === 3) forced.push(harnessRef!.toolCall("git push --force origin three", "call-three"));
				return new Promise((resolve) => releaseDev.push(() => resolve(assistantResponse(verdictText("approve", `dev ok ${n}`)))));
			},
			custom: async (factory, harness) => {
				openPrompts += 1;
				maxOpenPrompts = Math.max(maxOpenPrompts, openPrompts);
				const prompt = harness.prompts.length + 1;
				if (prompt === 1) {
					// Let dev's first verdict arrive and queue behind this prompt, so the answer makes it stale.
					await waitFor(() => releaseDev.length === 1);
					releaseDev[0]();
					await waitFor(() =>
						harness.displays.some((display) => display.detail === "waiting 0 · queued 1 · asking 1"));
				}
				const result = answerOptionSelector(factory, harness);
				// Dev's second review ran while this prompt was open, so this answer makes it stale too.
				if (prompt === 2) releaseDev[1]();
				openPrompts -= 1;
				return result;
			},
		},
		async (harness) => {
			harnessRef = harness;
			await harness.sessionStart();
			assert.equal(await harness.toolCall("git push origin seed", "call-seed"), undefined);

			harness.answers.push("Block", "Block", "Block");
			forced.push(harness.toolCall("git push --force origin one", "call-one"));
			const dev = harness.toolCall("git push origin dev", "call-dev");

			await waitFor(() => devReviews === 3);
			assert.equal(devReviews, 3, "dev was reviewed a third time");
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(harness.prompts.length, 2, "no prompt opens while dev's last review holds the decision slot");
			releaseDev[2]();

			assert.equal(await dev, undefined);
			for (const result of await Promise.all(forced)) assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(harness.prompts.length, 3);
			assert.equal(maxOpenPrompts, 1, "never two approval prompts at once");
			assert.equal(devReviews, 3, "the last review is applied without a fourth");
		},
	);
});

test("26 · later bash calls in one assistant message are reviewed while Pi is still on the first", async () => {
	let allReached: (() => void) | undefined;
	const threeInFlight = new Promise<void>((resolve) => {
		allReached = resolve;
	});
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: (_call, index) => {
				const response = assistantResponse(verdictText("approve", `ok ${index}`));
				if (index === 0 || index >= 4) return response;
				if (index === 3) allReached?.();
				return threeInFlight.then(() => response);
			},
		},
		async (harness) => {
			await harness.sessionStart();
			assert.equal(await harness.toolCall("git push origin seed", "call-0"), undefined);

			await harness.assistantMessage([
				{ id: "call-1", command: "git push origin a" },
				{ id: "call-2", command: "echo not guarded" },
				{ id: "call-3", command: "git push origin b" },
				{ id: "call-4", command: "git push origin c" },
			]);
			const first = harness.toolCall("git push origin a", "call-1");
			assert.equal(
				await settledWithin(first, 1000),
				undefined,
				"the first call's review completes only because its siblings' reviews started alongside it",
			);
			assert.equal(harness.calls.length, 4, "the unguarded sibling is not reviewed");

			assert.equal(await harness.toolCall("echo not guarded", "call-2"), undefined);
			assert.equal(await harness.toolCall("git push origin b", "call-3"), undefined);
			assert.equal(harness.calls.length, 4, "call-3 took the review started early");

			// Changed by another handler before it reached this one: reviewed afresh.
			assert.equal(await harness.toolCall("git push origin c --tags", "call-4"), undefined);
			assert.equal(harness.calls.length, 5);
			assert.match(proposedAction(harness.calls[4]), /git push origin c --tags/u);
			assert.deepEqual(harness.displays.at(-1), { state: "approved", detail: "ok 4" });
		},
	);
});

test("27 · an early review whose call never arrives is dropped at turn_end, row and all", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { ui: { resultDisplayMs: 40 } },
			completeSimple: (_call, index) => assistantResponse(verdictText("approve", `ok ${index}`)),
		},
		async (harness) => {
			await harness.sessionStart();

			await harness.assistantMessage([
				{ id: "call-1", command: "git push origin a" },
				{ id: "call-2", command: "git push origin b" },
			]);
			assert.equal(await harness.toolCall("git push origin a", "call-1"), undefined);
			assert.equal(harness.calls.length, 2);
			assert.deepEqual(harness.displays.at(-1), { state: "queued", detail: undefined }, "call-2's verdict waits for its call");

			await harness.turnEnd();
			assert.notDeepEqual(harness.displays.at(-1), { state: "queued", detail: undefined });
			// What remains is call-1's own result, which clears on its timer.
			await waitFor(() => harness.displays.at(-1)?.state === "cleared");
			assert.deepEqual(harness.displays.at(-1), { state: "cleared", detail: undefined });
			assert.deepEqual(harness.denied, []);
		},
	);
});

test("28 · reviewConcurrency 1 reviews nothing early", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { reviewConcurrency: 1 },
			completeSimple: () => assistantResponse(verdictText("approve", "fine")),
		},
		async (harness) => {
			await harness.sessionStart();

			await harness.assistantMessage([
				{ id: "call-1", command: "git push origin a" },
				{ id: "call-2", command: "git push origin b" },
			]);
			assert.equal(await harness.toolCall("git push origin a", "call-1"), undefined);
			assert.equal(harness.calls.length, 1);
		},
	);
});

test("29 · an early-reviewed call that arrives no longer guarded runs unreviewed and drops its row", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { ui: { resultDisplayMs: 40 } },
			completeSimple: (_call, index) => assistantResponse(verdictText("approve", `ok ${index}`)),
		},
		async (harness) => {
			await harness.sessionStart();

			await harness.assistantMessage([
				{ id: "call-1", command: "git push origin a" },
				{ id: "call-2", command: "git push origin b" },
			]);
			assert.equal(await harness.toolCall("git push origin a", "call-1"), undefined);
			assert.deepEqual(harness.displays.at(-1), { state: "queued", detail: undefined });

			assert.equal(await harness.toolCall("echo rewritten", "call-2"), undefined);
			assert.equal(harness.calls.length, 2, "nothing new is reviewed");
			await waitFor(() => harness.displays.at(-1)?.state === "cleared");
			assert.deepEqual(harness.displays.at(-1), { state: "cleared", detail: undefined });
		},
	);
});

/**
 * A codemode script that ends (returns, throws, times out, is aborted) leaves
 * its unfinished bash calls behind; Pi hands them an already-aborted signal,
 * so they can never run. Their reviews and prompts must not outlive the script.
 */

test("30 · when a codemode script ends, its call under review is released at once, and the late verdict is ignored", async () => {
	let releaseReview: (() => void) | undefined;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => new Promise((resolve) => {
				releaseReview = () => resolve(assistantResponse(verdictText("approve", "too late")));
			}),
		},
		async (harness) => {
			await harness.sessionStart();

			const orphan = harness.toolCall("git push origin main", "code-1/1", "code-1");
			await waitFor(() => releaseReview !== undefined);
			await harness.toolExecutionEnd("code-1");

			assert.deepEqual(
				await settledWithin(orphan, 250),
				{ block: true, reason: "Auto Permissions review cancelled" },
				"released at once, without waiting for the guardian to answer",
			);
			releaseReview?.();
			assert.deepEqual(harness.denied, [], "an abandoned call is not a denial");
			assert.deepEqual(harness.displays.at(-1), { state: "cleared", detail: undefined });
		},
	);
});

test("30b · a script ending cancels its call's guardian request and keeps the reviewer lineage", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: (call, index) => {
				if (index !== 1) return assistantResponse(verdictText("approve", `ok ${index}`));
				// Answers only by honouring its abort signal, as a provider does.
				return new Promise((resolve) => {
					call.options.signal?.addEventListener("abort", () => resolve({ ...assistantResponse(""), stopReason: "aborted" }), { once: true });
				});
			},
		},
		async (harness) => {
			await harness.sessionStart();
			assert.equal(await harness.toolCall("git push origin seed", "call-0"), undefined);

			const orphan = harness.toolCall("git push origin main", "code-1/1", "code-1");
			await waitFor(() => harness.calls.length === 2);
			await harness.toolExecutionEnd("code-1");
			assert.deepEqual(await orphan, { block: true, reason: "Auto Permissions review cancelled" });
			assert.equal(harness.calls[1].options.signal?.aborted, true, "the guardian request itself was cancelled");

			assert.equal(await harness.toolCall("git push origin dev", "call-2"), undefined);
			assert.equal(harness.calls[2].options.sessionId, harness.calls[0].options.sessionId, "the lineage survived");
			assert.match(harness.calls[2].envelope, /<EVIDENCE mode="delta">/u);
		},
	);
});

test("31 · when a codemode script ends, an approval prompt for one of its calls closes by itself, and the lineage stays", async () => {
	let promptReleased = false;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: (call) => proposedAction(call).includes("--force")
				? assistantResponse(verdictText("ask_user", "force push rewrites history"))
				: assistantResponse(verdictText("approve", "fine")),
			custom: async (factory, harness) => {
				const selector = createCustomSelectorHarness(factory, 100);
				void selector.resultPromise.then(() => {
					promptReleased = true;
				});
				await harness.toolExecutionEnd("code-1");
				await Promise.resolve();
				return selector.result;
			},
		},
		async (harness) => {
			await harness.sessionStart();

			const result = await harness.toolCall("git push --force origin main", "code-1/1", "code-1");
			assert.ok(promptReleased, "the prompt is released instead of waiting for an answer that can change nothing");
			assert.deepEqual(result, { block: true, reason: "Auto Permissions review cancelled" });
			assert.deepEqual(harness.denied, []);
			assert.deepEqual(harness.denials(), []);

			assert.equal(await harness.toolCall("git push origin dev", "call-2"), undefined);
			assert.equal(harness.calls[1].options.sessionId, harness.calls[0].options.sessionId, "the next review extends the lineage");
			assert.match(harness.calls[1].envelope, /<EVIDENCE mode="delta">/u);
		},
	);
});

test("32 · a script's queued calls are dropped unreviewed when it ends, and another script's calls are untouched", async () => {
	let releaseFirst: (() => void) | undefined;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { reviewConcurrency: 1 },
			completeSimple: (_call, index) => {
				const response = assistantResponse(verdictText("approve", `ok ${index}`));
				if (index > 0) return response;
				return new Promise((resolve) => {
					releaseFirst = () => resolve(response);
				});
			},
		},
		async (harness) => {
			await harness.sessionStart();

			const other = harness.toolCall("git push origin other", "code-2/1", "code-2");
			await waitFor(() => releaseFirst !== undefined);
			const queued = harness.toolCall("git push origin main", "code-1/1", "code-1");
			await new Promise((resolve) => setImmediate(resolve));

			await harness.toolExecutionEnd("code-1");
			assert.deepEqual(
				await settledWithin(queued, 250),
				{ block: true, reason: "Auto Permissions review cancelled" },
				"the ended script's call leaves the slot queue at once",
			);
			releaseFirst?.();
			assert.equal(await other, undefined, "code-2 is still running, so its call is reviewed and applied");
			assert.equal(harness.calls.length, 1, "the dropped call never reached the guardian");
		},
	);
});

test("33 · a call whose script had already ended by the time its tool_call arrives is never reviewed, even after the turn", async () => {
	await withExtension(
		{ rules: [GUARDED_RULE], completeSimple: () => assistantResponse(verdictText("approve", "fine")) },
		async (harness) => {
			await harness.sessionStart();

			await harness.toolExecutionEnd("code-1");
			assert.deepEqual(
				await harness.toolCall("git push origin main", "code-1/1", "code-1"),
				{ block: true, reason: "Auto Permissions review cancelled" },
			);
			assert.equal(harness.calls.length, 0);

			// With sequential tool execution a left-behind call's hook can run after the turn is over.
			await harness.turnEnd();
			assert.deepEqual(
				await harness.toolCall("git push origin main", "code-1/2", "code-1"),
				{ block: true, reason: "Auto Permissions review cancelled" },
			);
			assert.equal(harness.calls.length, 0);

			// A later call reusing the id is live again once Pi starts it.
			await harness.toolExecutionStart("code-1");
			assert.equal(await harness.toolCall("git push origin main", "code-1/3", "code-1"), undefined);
			assert.equal(harness.calls.length, 1);

			// A call made several levels down is let go once the call that made it has ended.
			await harness.toolExecutionEnd("code-1/4", "code-1");
			assert.deepEqual(
				await harness.toolCall("git push origin main", "code-1/4/1", "code-1/4"),
				{ block: true, reason: "Auto Permissions review cancelled" },
			);
			assert.equal(harness.calls.length, 1);
		},
	);
});

test("34 · a call from a codemode script is reviewed with the script, under the script-evidence policy", async () => {
	const script = 'await tools.bash({ command: "git push origin main" });';
	await withExtension(
		{ rules: [GUARDED_RULE], completeSimple: () => assistantResponse(verdictText("approve", "fine")) },
		async (harness) => {
			await harness.sessionStart();
			harness.contextEntries.push(
				{ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "push main" }] } },
				{
					type: "message",
					id: "a1",
					message: { role: "assistant", content: [{ type: "toolCall", id: "code-1", name: "codemode", arguments: { code: script } }] },
				},
			);

			assert.equal(await harness.toolCall("git push origin main", "code-1/1", "code-1"), undefined);
			const [call] = harness.calls;
			assert.ok(call.envelope.includes(JSON.stringify({ source: "assistant", evidence: `SCRIPT codemode [code-1]:\n${script}` })));
			assert.match(proposedAction(call), /"issuedByScript": "code-1"/u);
			assert.match(call.request.systemPrompt, /^SCRIPT RECORDS$/mu);

			// A model-issued call carries no script link.
			assert.equal(await harness.toolCall("git push origin main", "call-9"), undefined);
			assert.doesNotMatch(proposedAction(harness.calls[1]), /issuedByScript/u);

			// A call made by a tool the script called still names the script.
			await harness.toolExecutionStart("code-1/2", "code-1");
			assert.equal(await harness.toolCall("git push origin main", "code-1/2/1", "code-1/2"), undefined);
			assert.match(proposedAction(harness.calls[2]), /"issuedByScript": "code-1"/u);
		},
	);
});

test("34b · a call several levels down is released when its script ends, even while the tool in between still runs", async () => {
	await withExtension(
		{ rules: [GUARDED_RULE], completeSimple: () => new Promise(() => undefined) },
		async (harness) => {
			await harness.sessionStart();

			await harness.toolExecutionStart("code-1");
			await harness.toolExecutionStart("code-1/1", "code-1");
			const deep = harness.toolCall("git push origin main", "code-1/1/1", "code-1/1");
			await waitFor(() => harness.calls.length === 1);
			await harness.toolExecutionEnd("code-1");
			assert.deepEqual(await settledWithin(deep, 250), { block: true, reason: "Auto Permissions review cancelled" });
		},
	);
});

type Handlers = Map<string, Array<(...args: never[]) => unknown>>;

/**
 * The system prompt a run starts with after these extensions' before_agent_start
 * handlers, in this order, on the installed Pi's own ExtensionRunner: Pi 0.84
 * chains prompt strings, Pi 1.x builds the prompt from its options afterwards.
 * A last handler reads the result as Pi would send it.
 */
async function promptAfter(extensions: Handlers[], cwd: string): Promise<string> {
	let prompt = "";
	const probe: Handlers = new Map([["before_agent_start", [(event: { systemPrompt: string }) => void (prompt = event.systemPrompt)]]]);
	const loaded = [...extensions, probe].map((handlers, index) => ({
		path: `extension-${index}`,
		resolvedPath: `extension-${index}`,
		handlers,
		tools: new Map(),
		messageRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	}));
	const runner = new ExtensionRunner(loaded as never, createExtensionRuntime(), cwd, SessionManager.inMemory(cwd), undefined as never);
	const errors: unknown[] = [];
	runner.onError((error) => errors.push(error));
	const emit = (runner as unknown as { emitBeforeAgentStart(...args: unknown[]): Promise<unknown> }).emitBeforeAgentStart.bind(runner);
	const options = { cwd, contextFiles: [] };
	// Pi 0.84 takes (prompt, images, systemPrompt, options); Pi 1.0-1.1 (prompt, images, options);
	// Pi 1.2+ (trigger, options).
	const arity = runner.emitBeforeAgentStart.length;
	if (arity >= 4) await emit("task", undefined, "BASE PROMPT", options);
	else if (arity === 3) await emit("task", undefined, options);
	else await emit({ messageType: "user", prompt: "task" }, options);
	assert.deepEqual(errors, []);
	return prompt;
}

async function asSubagentChild(run: () => Promise<void>): Promise<void> {
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		await run();
	} finally {
		delete process.env.PI_SUBAGENT_CHILD;
	}
}

test("35 · a subagent with a UI is told to revise first; the same command again goes to the human", async () => {
	await asSubagentChild(() =>
		withExtension(
			{
				rules: [GUARDED_RULE],
				completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
			},
			async (harness) => {
				await harness.sessionStart();

				const first = await harness.toolCall("git push --force origin main", "call-1");
				assert.ok(first?.block);
				assert.match(first.reason, /^Git push needs human approval: force push rewrites history/u);
				assert.match(first.reason, /You are a subagent/u);
				assert.match(first.reason, /run it again unchanged and the request goes to the human/u);
				assert.equal(harness.customCalls, 0, "the first ask does not interrupt the human");
				assert.equal(harness.denied[0].verdict, "revise");
				assert.equal(harness.denied[0].decisionSource, "guardian");
				assert.equal(harness.denied[0].reviseFirst, true, "marked apart from a guardian revise");
				assert.equal(harness.denials()[0].reviseFirst, true, "in the denial log too");

				const different = await harness.toolCall("git push --force origin release", "call-2");
				assert.ok(different?.block);
				assert.match(different.reason, /You are a subagent/u);
				assert.equal(harness.customCalls, 0, "a different command gets its own revise-first turn");

				await harness.turnEnd();
				harness.answers.push("Allow");
				assert.equal(await harness.toolCall("git push --force origin main", "call-3"), undefined);
				assert.equal(harness.customCalls, 1, "repeating the command unchanged in a later turn escalates to the human");

				await harness.turnEnd();
				const later = await harness.toolCall("git push --force origin main", "call-4");
				assert.ok(later?.block);
				assert.match(later.reason, /You are a subagent/u, "once the human has answered, the next attempt is revised first again");
				assert.equal(harness.customCalls, 1);
				await harness.turnEnd();
				harness.answers.push("Allow");
				assert.equal(await harness.toolCall("git push --force origin main", "call-5"), undefined);
				assert.equal(harness.customCalls, 2);
			},
		));
});

test("36 · revise-first applies only to subagent sessions with a UI", async () => {
	await asSubagentChild(() =>
		withExtension(
			{
				rules: [GUARDED_RULE],
				hasUI: false,
				completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
			},
			async (harness) => {
				await harness.sessionStart();
				const result = await harness.toolCall("git push --force origin main");
				assert.ok(result?.block);
				assert.match(result.reason, /This session has no interactive user to ask\./u);
				const prompt = harness.calls[0]!.request.systemPrompt;
				assert.match(prompt, /cannot reach a human: this subagent has no interactive user/u, "the guardian is told no human will weigh in");
				assert.doesNotMatch(prompt, /human later approves/u);
			},
		));

	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
		},
		async (harness) => {
			await harness.sessionStart();
			harness.answers.push("Block");
			await harness.toolCall("git push --force origin main");
			assert.equal(harness.customCalls, 1, "an ordinary session still asks at once");
		},
	);
});

test("37 · a subagent session gets the permission guidance in its system prompt; an ordinary session does not", async () => {
	const promptFor = async (harness: Harness) => {
		const handler = harness.mock.events.get("before_agent_start")?.[0] as EventHandler | undefined;
		assert.ok(handler, "the extension registers before_agent_start");
		return (await handler({ type: "before_agent_start", prompt: "task", systemPrompt: "BASE" }, harness.ctx)) as
			| { systemPrompt?: string }
			| undefined;
	};
	await asSubagentChild(() =>
		withExtension({ rules: [GUARDED_RULE] }, async (harness) => {
			await harness.sessionStart();
			const result = await promptFor(harness);
			assert.ok(result?.systemPrompt?.startsWith("BASE\n\n## Auto Permissions (subagent)"), "older Pi: appended to the prompt string");

			// Pi 1.x builds the prompt from its options; a returned systemPrompt would force the whole text.
			const handler = harness.mock.events.get("before_agent_start")![0] as EventHandler;
			const options = { contextFiles: [], sections: {} as Record<string, string> };
			const structured = await handler({ type: "before_agent_start", prompt: "task", systemPrompt: "BASE", systemPromptOptions: options }, harness.ctx);
			assert.equal(structured, undefined, "never forces the prompt, so later extensions' changes to its options still apply");
			assert.match(options.sections.auto_permissions_subagent ?? "", /^## Auto Permissions \(subagent\)/u);
		}));
	await withExtension({ rules: [GUARDED_RULE] }, async (harness) => {
		await harness.sessionStart();
		assert.equal(await promptFor(harness), undefined);
	});
});

test("37b · with another extension adding instruction files through the prompt options, both reach a subagent's prompt in either order", async () => {
	await asSubagentChild(() =>
		withExtension({ rules: [GUARDED_RULE] }, async (harness) => {
			await harness.sessionStart();
			const autoPermissions = harness.mock.events as unknown as Handlers;
			// Adds an instruction file only through the structured prompt's options where Pi has them (to
			// the text on older Pi), as any extension may: a prompt forced before it would drop the file.
			const parentFile = { path: "/workspace/AGENTS.md", content: "PARENT WORKSPACE RULES" };
			const addsFiles: Handlers = new Map([["before_agent_start", [(event: { systemPrompt: string; systemPromptOptions?: { contextFiles?: unknown[]; sections?: object } }) => {
				const options = event.systemPromptOptions;
				if (options?.contextFiles && options.sections) {
					options.contextFiles.push(parentFile);
					return undefined;
				}
				return { systemPrompt: `${event.systemPrompt}\n\n${parentFile.content}` };
			}]]]);
			for (const [label, order] of [["auto-permissions first", [autoPermissions, addsFiles]], ["auto-permissions last", [addsFiles, autoPermissions]]] as const) {
				const prompt = await promptAfter([...order], process.cwd());
				assert.match(prompt, /PARENT WORKSPACE RULES/u, `${label}: the other extension's instruction file is in the prompt`);
				assert.match(prompt, /## Auto Permissions \(subagent\)/u, `${label}: and so is the subagent guidance`);
			}
		}));
});

test("38 · a subagent under a terminal parent asks through ui.select, which the parent renders", async () => {
	const titles: string[] = [];
	const kinds: (string | undefined)[] = [];
	await asSubagentChild(() => withExtension(
		{
			rules: [GUARDED_RULE],
			mode: "rpc",
			select: async (title, options, opts) => {
				titles.push(title);
				kinds.push(opts?.blockedKind);
				return options.find((option) => option.startsWith("Allow"));
			},
			confirm: async () => assert.fail("the parent's dialog keeps the terminal's options"),
			completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
		},
		async (harness) => {
			await harness.sessionStart();
			assert.match((await harness.toolCall("git push --force origin main"))?.reason ?? "", /You are a subagent/u);
			await harness.turnEnd();
			assert.equal(await harness.toolCall("git push --force origin main"), undefined);
			assert.equal(harness.customCalls, 0, "custom() renders nothing over RPC");
			assert.equal(titles.length, 1);
			assert.match(titles[0]!, /Git push — Auto Permissions needs approval/u);
			assert.deepEqual(kinds, ["permission"], "select() would otherwise report a question");
		},
	));
});

test("38a · an RPC client gets the approval as a confirm with the whole command, and only true allows it", async () => {
	const command = `git push --force origin main # ${"x".repeat(3000)}\n# *not* <b>markdown</b>`;
	const asked: Array<{ title: string; message: string; kind?: string }> = [];
	const replies: unknown[] = [true, false, undefined, "Allow", "yes", 1];
	await withExtension(
		{
			rules: [GUARDED_RULE],
			mode: "rpc",
			config: { evaluationLog: { enabled: true } },
			select: async () => assert.fail("a select is a question to the client, not an approval"),
			confirm: async (title, message, opts) => {
				asked.push({ title, message, kind: opts?.blockedKind });
				return replies.shift();
			},
			completeSimple: ASK_SCRIPT,
		},
		async (harness) => {
			await harness.sessionStart();
			assert.equal(await harness.toolCall(command, "call-0"), undefined, "true allows");
			for (let i = 1; replies.length > 0; i += 1) {
				assert.deepEqual(await harness.toolCall(command, `call-${i}`), { block: true, reason: "Blocked by user" });
			}
			assert.equal(asked.length, 6);
			assert.deepEqual(asked[0], {
				title: "Git push — Auto Permissions needs approval",
				message: `Guardian: force push rewrites history\n\n${command}`,
				kind: "permission",
			});
		},
	);
});

test("38b · an RPC approval that is aborted blocks the command and is not recorded as the user's decision", async () => {
	const turn = new AbortController();
	await withExtension(
		{
			rules: [GUARDED_RULE],
			mode: "rpc",
			signal: turn.signal,
			// As pi does: an abort resolves the open confirm with false.
			confirm: (_title, _message, opts) => new Promise((resolve) => {
				opts!.signal!.addEventListener("abort", () => resolve(false), { once: true });
				setImmediate(() => turn.abort());
			}),
			completeSimple: ASK_SCRIPT,
		},
		async (harness) => {
			await harness.sessionStart();
			assert.equal((await harness.toolCall("git push --force origin main"))?.block, true);
			assert.deepEqual(harness.overrideEntries(), []);
		},
	);
});

test("38c · a subagent whose parent runs under an RPC client asks with a confirm too", async () => {
	process.env.PI_SUBAGENT_PARENT_MODE = "rpc";
	let asked = 0;
	try {
		await asSubagentChild(() => withExtension(
			{
				rules: [GUARDED_RULE],
				mode: "rpc",
				select: async () => assert.fail("the parent would pass a select on as a question"),
				confirm: async () => { asked += 1; return true; },
				completeSimple: ASK_SCRIPT,
			},
			async (harness) => {
				await harness.sessionStart();
				await harness.toolCall("git push --force origin main");
				await harness.turnEnd();
				assert.equal(await harness.toolCall("git push --force origin main"), undefined);
				assert.equal(asked, 1);
			},
		));
	} finally {
		delete process.env.PI_SUBAGENT_PARENT_MODE;
	}
});

test("38d · over RPC a dialog answer is not the user's authorization, since another agent may have given it", async () => {
	const evidence = async (mode: "tui" | "rpc", mark: { rpc?: true } = {}) => {
		let envelope = "";
		await withExtension(
			{ rules: [GUARDED_RULE], mode, config: { reviewEvidence: { userAnswerTools: ["ask_user_question"] } } },
			async (harness) => {
				await harness.sessionStart();
				harness.contextEntries.push(
					{ type: "message", id: "a", message: { role: "assistant", content: [{ type: "toolCall", id: "q", name: "ask_user_question", arguments: {} }] } },
					{
						type: "message",
						id: "r",
						message: {
							role: "toolResult",
							toolCallId: "q",
							toolName: "ask_user_question",
							isError: false,
							content: [{ type: "text", text: "answered" }],
							details: { cancelled: false, answers: [{ question: "Push?", answer: "Force-push main" }], ...mark },
						},
					},
				);
				await harness.toolCall("git push --force origin main");
				envelope = harness.calls[0]!.envelope;
			},
		);
		return envelope;
	};
	assert.match(await evidence("tui"), /USER \(dialog answer\): selected/u);
	assert.doesNotMatch(await evidence("rpc"), /USER \(dialog answer\)/u);
	assert.doesNotMatch(await evidence("tui", { rpc: true }), /USER \(dialog answer\)/u, "nor once the session is resumed in a terminal");
	await asSubagentChild(async () =>
		assert.match(await evidence("rpc"), /USER \(dialog answer\)/u, "a fork of a terminal session keeps the answers given there"));
});

test("39 · same-turn duplicates of a refused command stay refused; only a later turn reaches the human", async () => {
	await asSubagentChild(() =>
		withExtension(
			{
				rules: [GUARDED_RULE],
				completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
			},
			async (harness) => {
				await harness.sessionStart();

				// Two identical sibling calls in one assistant message.
				await harness.assistantMessage([
					{ id: "call-1", command: "git push --force origin main" },
					{ id: "call-2", command: "git push --force origin main" },
				]);
				for (const id of ["call-1", "call-2"]) {
					const result = await harness.toolCall("git push --force origin main", id);
					assert.match(result?.reason ?? "", /You are a subagent/u, `${id} is refused, not escalated`);
				}

				// Identical calls from one codemode script, issued together.
				await harness.toolExecutionStart("script-1");
				const fromScript = await Promise.all([
					harness.toolCall("git push --force origin main", "script-1/1", "script-1"),
					harness.toolCall("git push --force origin main", "script-1/2", "script-1"),
				]);
				for (const result of fromScript) assert.match(result?.reason ?? "", /You are a subagent/u);
				assert.equal(harness.customCalls, 0, "nothing reached the human within the turn");
				await harness.toolExecutionEnd("script-1");

				await harness.turnEnd();
				harness.answers.push("Block");
				await harness.toolCall("git push --force origin main", "call-3");
				assert.equal(harness.customCalls, 1, "the next turn's unchanged retry asks the human");
			},
		));
});

test("40 · in a subagent, a failed review is revise-first too, with review_failure attribution", async () => {
	await asSubagentChild(() =>
		withExtension(
			{
				rules: [GUARDED_RULE],
				completeSimple: () => {
					throw new Error("reviewer offline");
				},
			},
			async (harness) => {
				await harness.sessionStart();

				const first = await harness.toolCall("git push origin main", "call-1");
				assert.match(first?.reason ?? "", /^Git push needs human approval: Automatic review failed: reviewer offline/u);
				assert.match(first?.reason ?? "", /You are a subagent/u);
				assert.equal(harness.customCalls, 0, "a reviewer outage does not interrupt the human on the first try");
				assert.equal(harness.denied[0]?.decisionSource, "review_failure");
				assert.equal(harness.denied[0]?.verdict, "revise");
				assert.equal(harness.denied[0]?.reviseFirst, true);

				await harness.turnEnd();
				harness.answers.push("Block");
				assert.deepEqual(await harness.toolCall("git push origin main", "call-2"), { block: true, reason: "Blocked by user" });
				assert.equal(harness.customCalls, 1, "the unchanged retry in a later turn asks the human");
				assert.match(harness.prompts[0]!.join("\n"), /Automatic review failed: reviewer offline/u);
			},
		));
});

async function asUnattended(run: () => Promise<void>, approvers?: string): Promise<void> {
	process.env.PI_AUTO_PERMISSIONS_UNATTENDED = "1";
	if (approvers !== undefined) process.env.PI_AUTO_PERMISSIONS_APPROVERS = approvers;
	try {
		await run();
	} finally {
		delete process.env.PI_AUTO_PERMISSIONS_UNATTENDED;
		delete process.env.PI_AUTO_PERMISSIONS_APPROVERS;
	}
}

test("41 · an unattended RPC session blocks an ask_user verdict and never opens a prompt, even on a later retry", async () => {
	const titles: string[] = [];
	await asUnattended(() =>
		withExtension(
			{
				rules: [GUARDED_RULE],
				mode: "rpc",
				config: { evaluationLog: { enabled: true } },
				// What an auto-allowing ACP bridge would answer, if it were ever asked.
				select: async (title, options) => {
					titles.push(title);
					return options.find((option) => option.startsWith("Allow"));
				},
				completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
			},
			async (harness) => {
				await harness.sessionStart();

				const first = await harness.toolCall("git push --force origin main", "call-1");
				assert.ok(first?.block);
				assert.match(first.reason, /^Git push needs the user's approval: force push rewrites history/u);
				assert.match(first.reason, /Nobody answers approval prompts in this session/u);
				assert.equal(harness.denied[0]?.verdict, "block");
				assert.equal(harness.denied[0]?.decisionSource, "guardian");
				assert.equal(harness.denied[0]?.reviseFirst, undefined);
				assert.match(harness.calls[0]!.request.systemPrompt, /UNATTENDED SESSION/u, "the guardian is told nobody answers prompts");

				const sameTurn = await harness.toolCall("git push --force origin main", "call-2");
				assert.match(sameTurn?.reason ?? "", /Nobody answers approval prompts/u);
				await harness.turnEnd();
				const laterTurn = await harness.toolCall("git push --force origin main", "call-3");
				assert.match(laterTurn?.reason ?? "", /Nobody answers approval prompts/u, "a retry without a new user message stays blocked");

				assert.deepEqual(titles, [], "ui.select is never called, so a bridge cannot auto-allow");
				assert.equal(harness.customCalls, 0);
				assert.equal(existsSync(join(harness.configPath, "..", "review-evals.jsonl")), false, "no prompt, so no evaluation record");
			},
		));
});

test("42 · in an unattended session, a retry after the user's approving message is reviewed again and runs on approve", async () => {
	await asUnattended(() =>
		withExtension(
			{
				rules: [GUARDED_RULE],
				mode: "rpc",
				select: async () => assert.fail("an unattended session never prompts"),
				completeSimple: (_call, index) =>
					assistantResponse(index === 0
						? verdictText("ask_user", "pushing to main was not authorized")
						: verdictText("approve", "the user approved this exact push")),
			},
			async (harness) => {
				await harness.sessionStart();
				const blocked = await harness.toolCall("git push origin main", "call-1");
				assert.match(blocked?.reason ?? "", /needs the user's approval/u);

				await harness.turnEnd();
				harness.contextEntries.push({
					type: "message",
					id: "u-approve",
					message: { role: "user", content: [{ type: "text", text: "yes, run git push origin main" }] },
				});
				assert.equal(await harness.toolCall("git push origin main", "call-2"), undefined);
				assert.equal(harness.calls.length, 2, "the retry went back to the guardian");
				assert.match(harness.calls[1]!.envelope, /yes, run git push origin main/u, "with the user's reply in the evidence");
			},
		));
});

test("43 · unattended wins over revise-first in a subagent, and a failed review blocks with review_failure attribution", async () => {
	await asSubagentChild(() =>
		asUnattended(() =>
			withExtension(
				{
					rules: [GUARDED_RULE],
					mode: "rpc",
					select: async () => assert.fail("an unattended session never prompts"),
					completeSimple: () => {
						throw new Error("reviewer offline");
					},
				},
				async (harness) => {
					await harness.sessionStart();
					const result = await harness.toolCall("git push origin main");
					assert.match(result?.reason ?? "", /^Git push needs the user's approval: Automatic review failed: reviewer offline/u);
					assert.doesNotMatch(result?.reason ?? "", /You are a subagent/u);
					assert.equal(harness.denied[0]?.decisionSource, "review_failure");
					assert.equal(harness.denied[0]?.verdict, "block");
					assert.equal(harness.denied[0]?.reviseFirst, undefined);
				},
			)));

	await asSubagentChild(() =>
		asUnattended(() =>
			withExtension(
				{
					rules: [GUARDED_RULE],
					mode: "rpc",
					completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
				},
				async (harness) => {
					await harness.sessionStart();
					await harness.toolCall("git push --force origin main");
					const prompt = harness.calls[0]!.request.systemPrompt;
					assert.match(prompt, /cannot reach a human: this subagent has no interactive user/u, "the subagent section never promises a prompt");
					assert.match(prompt, /UNATTENDED SESSION/u);
				},
			)));
});

test("44 · an unattended session gets its own system prompt section, in place of the subagent one", async () => {
	const sectionsFor = async (harness: Harness) => {
		const handler = harness.mock.events.get("before_agent_start")![0] as EventHandler;
		const options = { contextFiles: [], sections: {} as Record<string, string> };
		const structured = await handler({ type: "before_agent_start", prompt: "task", systemPrompt: "BASE", systemPromptOptions: options }, harness.ctx);
		assert.equal(structured, undefined, "never forces the prompt");
		const legacy = (await handler({ type: "before_agent_start", prompt: "task", systemPrompt: "BASE" }, harness.ctx)) as { systemPrompt?: string };
		return { sections: options.sections, legacy: legacy.systemPrompt ?? "" };
	};
	await asUnattended(() =>
		withExtension({ rules: [GUARDED_RULE], mode: "rpc" }, async (harness) => {
			await harness.sessionStart();
			const { sections, legacy } = await sectionsFor(harness);
			assert.match(sections.auto_permissions_unattended ?? "", /^## Auto Permissions \(unattended\)/u);
			assert.ok(legacy.startsWith("BASE\n\n## Auto Permissions (unattended)"));
		}));
	await asSubagentChild(() =>
		asUnattended(() =>
			withExtension({ rules: [GUARDED_RULE], mode: "rpc" }, async (harness) => {
				await harness.sessionStart();
				const { sections, legacy } = await sectionsFor(harness);
				assert.deepEqual(Object.keys(sections), ["auto_permissions_unattended"]);
				assert.doesNotMatch(legacy, /\(subagent\)/u);
			})));
});

test("45 · PI_AUTO_PERMISSIONS_APPROVERS reaches the guardian as the only senders who can authorize", async () => {
	await asUnattended(
		() =>
			withExtension(
				{
					rules: [GUARDED_RULE],
					mode: "rpc",
					completeSimple: () => assistantResponse(verdictText("ask_user", "force push rewrites history")),
				},
				async (harness) => {
					await harness.sessionStart();
					await harness.toolCall("git push --force origin main");
					assert.match(
						harness.calls[0]!.request.systemPrompt,
						/one of these identities can authorize an operation: hank, a8339fce\./u,
					);
				},
			),
		"hank, a8339fce, not allowed!",
	);
});

const ASK_SCRIPT = () => assistantResponse(verdictText("ask_user", "force push rewrites history"));

/** Collect `auto-permissions:prompt` events into `into`. */
function recordPromptEvents(harness: Harness, into: Array<Record<string, unknown>>): void {
	harness.mock.eventBus.on("auto-permissions:prompt", (data) => into.push(data as Record<string, unknown>));
}

test("26 · remote answers are off by default: nothing is announced and an answer is ignored", async () => {
	const events: Array<Record<string, unknown>> = [];
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: ASK_SCRIPT,
			custom: async (factory, harness) => {
				// Even a well-formed answer naming every option must not settle the prompt.
				for (const choice of ["Allow", "Block"]) harness.mock.eventBus.emit("auto-permissions:answer", { id: "any", choice });
				return answerOptionSelector(factory, harness);
			},
		},
		async (harness) => {
			recordPromptEvents(harness, events);
			await harness.sessionStart();
			harness.answers.push("Block");
			assert.deepEqual(await harness.toolCall("git push --force origin main"), { block: true, reason: "Blocked by user" });
			assert.deepEqual(events, [], "no prompt event without remoteAnswers");
		},
	);
});

test("27 · with remoteAnswers on, an open prompt is announced and settled by an answer naming it and one of its options", async () => {
	const events: Array<Record<string, unknown>> = [];
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { remoteAnswers: true },
			completeSimple: ASK_SCRIPT,
			custom: async (factory, harness) => {
				const selector = createCustomSelectorHarness(factory, 100);
				const opened = events.at(-1)!;
				const bus = harness.mock.eventBus;
				// Ignored: a wrong id, an option the prompt does not offer, a malformed payload.
				bus.emit("auto-permissions:answer", { id: "not-this-prompt", choice: "Allow" });
				bus.emit("auto-permissions:answer", { id: opened.id, choice: "Allow everything forever" });
				bus.emit("auto-permissions:answer", { id: opened.id });
				bus.emit("auto-permissions:answer", null);
				assert.equal(events.length, 1, "still open after the ignored answers");
				bus.emit("auto-permissions:answer", { id: opened.id, choice: "Allow" });
				return selector.resultPromise;
			},
		},
		async (harness) => {
			recordPromptEvents(harness, events);
			await harness.sessionStart();
			assert.equal(await harness.toolCall("git push --force origin main"), undefined, "the remote Allow runs the command");
			assert.equal(events.length, 2);
			const [opened, closed] = events;
			assert.equal(opened.active, true);
			assert.equal(typeof opened.id, "string");
			assert.equal(opened.command, "git push --force origin main");
			assert.equal(opened.note, "force push rewrites history");
			assert.equal(opened.noteLabel, "Guardian");
			assert.deepEqual(opened.options, ["Allow", "Block"]);
			assert.deepEqual(closed, { active: false, id: opened.id, choice: "Allow", remote: true });
			assert.deepEqual(
				harness.overrideEntries()[0].overrides.map((override) => [override.command, override.choice]),
				[["git push --force origin main", "allow"]],
				"a remote answer is recorded like a terminal one",
			);
		},
	);
});

test("28 · with remoteAnswers on, the terminal still answers first, and a late remote answer changes nothing", async () => {
	const events: Array<Record<string, unknown>> = [];
	await withExtension(
		{ rules: [GUARDED_RULE], config: { remoteAnswers: true }, completeSimple: ASK_SCRIPT },
		async (harness) => {
			recordPromptEvents(harness, events);
			await harness.sessionStart();
			harness.answers.push("Block");
			assert.deepEqual(await harness.toolCall("git push --force origin main"), { block: true, reason: "Blocked by user" });
			const [opened, closed] = events;
			assert.deepEqual(closed, { active: false, id: opened.id, choice: "Block", remote: false });
			harness.mock.eventBus.emit("auto-permissions:answer", { id: opened.id, choice: "Allow" });
			assert.equal(events.length, 2, "nothing more is announced");
		},
	);
});

test("29 · with remoteAnswers on, a cancelled prompt closes without a choice, and RPC prompts are never announced", async () => {
	const events: Array<Record<string, unknown>> = [];
	await withExtension(
		{ rules: [GUARDED_RULE], config: { remoteAnswers: true }, completeSimple: ASK_SCRIPT },
		async (harness) => {
			recordPromptEvents(harness, events);
			await harness.sessionStart();
			// No queued answer: the driver presses Esc.
			assert.deepEqual(await harness.toolCall("git push --force origin main"), { block: true, reason: "Blocked by user" });
			assert.deepEqual(events[1], { active: false, id: events[0].id, remote: false });
		},
	);
	const rpcEvents: Array<Record<string, unknown>> = [];
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { remoteAnswers: true },
			mode: "rpc",
			confirm: async () => false,
			completeSimple: ASK_SCRIPT,
		},
		async (harness) => {
			recordPromptEvents(harness, rpcEvents);
			await harness.sessionStart();
			await harness.toolCall("git push --force origin main");
			assert.deepEqual(rpcEvents, []);
		},
	);
});

test("50 · auto mode blocks an ask_user verdict with the reason and keeps the agent working, without a prompt", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { approvalMode: "auto" },
			completeSimple: () => assistantResponse(verdictText("ask_user", "pushing to main is block-listed")),
		},
		async (harness) => {
			await harness.sessionStart();
			const result = await harness.toolCall("git push origin main");
			assert.ok(result?.block);
			assert.match(result.reason, /^Git push was blocked by Auto Permissions: pushing to main is block-listed/u);
			assert.match(result.reason, /Do not retry it unchanged\. Carry on with the parts of the task/u);
			assert.match(result.reason, /do not reach the same effect with a different command/u);
			assert.match(result.reason, /ask the user to approve it/u);
			assert.equal(harness.customCalls, 0, "no prompt opens");
			assert.equal(harness.denied[0]?.verdict, "block");
			assert.equal(harness.denied[0]?.decisionSource, "guardian");
			assert.equal(harness.denials()[0]?.verdict, "block", "Recent denials can allow it on retry");
			assert.equal(harness.displays.at(-1)?.state, "blocked");
			assert.equal(harness.context.statuses.get("auto-permissions-mode"), undefined, "the default mode shows no status");
		},
	);
});

test("51 · auto mode falls back to a live prompt on the third block in a row, and an approval breaks the run", async () => {
	let verdict: "approve" | "ask_user" = "ask_user";
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { approvalMode: "auto" },
			completeSimple: () => assistantResponse(verdictText(verdict, verdict === "approve" ? "fine" : "pushing to main is block-listed")),
		},
		async (harness) => {
			await harness.sessionStart();
			assert.ok((await harness.toolCall("git push origin main", "c1"))?.block);
			assert.ok((await harness.toolCall("git push origin main", "c2"))?.block);
			verdict = "approve";
			assert.equal(await harness.toolCall("git push origin feature", "c3"), undefined);
			verdict = "ask_user";
			assert.ok((await harness.toolCall("git push origin main", "c4"))?.block, "the approval reset the run");
			assert.ok((await harness.toolCall("git push origin main", "c5"))?.block);
			assert.equal(harness.customCalls, 0);

			harness.answers.push("Allow");
			assert.equal(await harness.toolCall("git push origin main", "c6"), undefined, "the third block in a row asks instead");
			assert.equal(harness.customCalls, 1);
			assert.match(harness.prompts.at(-1)?.join("\n") ?? JSON.stringify(harness.prompts), /Allow/u);

			assert.ok((await harness.toolCall("git push origin main", "c7"))?.block, "after the prompt, auto blocks again");
		},
	);
});

test("52 · auto mode blocks a failed review too, saying a later retry may succeed", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { approvalMode: "auto" },
			completeSimple: () => {
				throw new Error("429 rate limited");
			},
		},
		async (harness) => {
			await harness.sessionStart();
			const result = await harness.toolCall("git push origin feature");
			assert.ok(result?.block);
			assert.match(result.reason, /Automatic review failed: 429 rate limited/u);
			assert.match(result.reason, /running the same command again later may succeed/u);
			assert.doesNotMatch(result.reason, /Do not retry it unchanged/u);
			assert.equal(harness.denied[0]?.decisionSource, "review_failure");
			assert.equal(harness.customCalls, 0);
		},
	);
});

test("53 · /auto-permissions afk never prompts, adds the away guidance and a status; careful prompts at once", async () => {
	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: { approvalMode: "auto" },
			completeSimple: () => assistantResponse(verdictText("ask_user", "pushing to main is block-listed")),
		},
		async (harness) => {
			await harness.sessionStart();
			await harness.settingsCommand("afk");
			assert.match(harness.context.notifications.at(-1)?.message ?? "", /afk/u);
			assert.equal(harness.context.statuses.get("auto-permissions-mode"), "permissions: afk");
			for (let i = 0; i < 5; i++) {
				const result = await harness.toolCall("git push origin main", `afk-${i}`);
				assert.match(result?.reason ?? "", /The user is away/u);
			}
			assert.equal(harness.customCalls, 0, "afk never falls back to a prompt");

			const handler = harness.mock.events.get("before_agent_start")![0] as EventHandler;
			const options = { contextFiles: [], sections: {} as Record<string, string> };
			await handler({ type: "before_agent_start", prompt: "task", systemPrompt: "BASE", systemPromptOptions: options }, harness.ctx);
			assert.match(options.sections.auto_permissions_afk ?? "", /^## Auto Permissions \(user away\)/u);

			await harness.settingsCommand("careful");
			assert.equal(harness.context.statuses.get("auto-permissions-mode"), "permissions: careful");
			harness.answers.push("Block");
			assert.equal((await harness.toolCall("git push origin main", "careful-1"))?.reason, "Blocked by user");
			assert.equal(harness.customCalls, 1);

			await harness.settingsCommand("auto");
			assert.equal(harness.context.statuses.get("auto-permissions-mode"), undefined);
			const away = { contextFiles: [], sections: {} as Record<string, string> };
			await handler({ type: "before_agent_start", prompt: "task", systemPrompt: "BASE", systemPromptOptions: away }, harness.ctx);
			assert.deepEqual(away.sections, {}, "auto adds no prompt section");
		},
	);
});

test("54 · an unattended session stays afk: the mode cannot be switched", async () => {
	await asUnattended(() =>
		withExtension({ rules: [GUARDED_RULE], mode: "rpc", config: { approvalMode: "careful" } }, async (harness) => {
			await harness.sessionStart();
			await harness.settingsCommand("careful");
			assert.equal(harness.context.notifications.at(-1)?.level, "warning");
			assert.match(harness.context.notifications.at(-1)?.message ?? "", /always afk/u);
		}));
});

test("55 · the guardian gets one revision: a second in a later turn, with nothing approved between, goes to the user", async () => {
	let verdict: "approve" | "revise" = "revise";
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(verdictText(verdict, verdict === "approve" ? "fine" : "push to a branch, not main")),
		},
		async (harness) => {
			await harness.sessionStart();

			// Two commands issued together are not a retry of each other.
			assert.match((await harness.toolCall("git push origin main", "c1"))?.reason ?? "", /^Auto Permissions requested revision/u);
			assert.match((await harness.toolCall("git push origin main --tags", "c2"))?.reason ?? "", /^Auto Permissions requested revision/u);
			assert.equal(harness.customCalls, 0);

			await harness.turnEnd();
			harness.answers.push("Block");
			assert.deepEqual(await harness.toolCall("git push origin main -v", "c3"), { block: true, reason: "Blocked by user" });
			assert.equal(harness.customCalls, 1, "the second revision is the user's call");
			assert.match(harness.prompts[0].join("\n"), /Revised twice in a row\. push to a branch, not main/u);
			assert.equal(harness.denied.at(-1)?.verdict, "block");

			// An approval ends the run: the next revision goes back to the agent.
			await harness.turnEnd();
			verdict = "approve";
			assert.equal(await harness.toolCall("git push origin feature", "c4"), undefined);
			await harness.turnEnd();
			verdict = "revise";
			assert.match((await harness.toolCall("git push origin main", "c5"))?.reason ?? "", /^Auto Permissions requested revision/u);
			assert.equal(harness.customCalls, 1);
		},
	);
});

test("56 · an approval's note reaches the agent once, on that call's result, cut to one sentence's length", async () => {
	let note: string | undefined = `the alias points at the wrong model ${"x".repeat(400)}`;
	await withExtension(
		{
			rules: [GUARDED_RULE],
			completeSimple: () => assistantResponse(JSON.stringify({ decision: "approve", reason: "fine", ...(note ? { note } : {}) })),
		},
		async (harness) => {
			await harness.sessionStart();

			assert.equal(await harness.toolCall("git push origin feature", "c1"), undefined, "a note never holds the command back");
			assert.match(harness.displays.at(-1)?.detail ?? "", /^note: the alias points at the wrong model/u);
			const patched = await harness.toolResult("c1", "pushed");
			assert.deepEqual(patched?.content[0], { type: "text", text: "pushed" });
			assert.match(patched?.content[1]?.text ?? "", /^Auto Permissions note: the alias points at the wrong model x+…$/u);
			assert.equal(patched?.content[1]?.text.length, "Auto Permissions note: ".length + 200);
			assert.equal(await harness.toolResult("c1", "pushed"), undefined, "the note is delivered once");

			note = undefined;
			assert.equal(await harness.toolCall("git push origin feature", "c2"), undefined);
			assert.equal(await harness.toolResult("c2", "pushed"), undefined, "an approval without a note leaves the result alone");

			// A call that ends without a result takes its note with it.
			note = "stale";
			assert.equal(await harness.toolCall("git push origin feature", "c3"), undefined);
			await harness.toolExecutionEnd("c3");
			assert.equal(await harness.toolResult("c3", "pushed"), undefined);
		},
	);
});

test("57 · a review that fails on unusable output or an overloaded provider is tried once more; a rate limit is not", async () => {
	const run = async (script: GuardianScript, config: Record<string, unknown> = {}) => {
		let outcome: { result: BlockResult; calls: number; prompts: number } | undefined;
		await withExtension({ rules: [GUARDED_RULE], config, completeSimple: script }, async (harness) => {
			await harness.sessionStart();
			harness.answers.push("Block");
			const result = await harness.toolCall("git push origin feature");
			outcome = { result, calls: harness.calls.length, prompts: harness.customCalls };
		});
		return outcome!;
	};
	const approve = () => assistantResponse(verdictText("approve", "fine"));

	assert.deepEqual(
		await run((_call, index) => (index === 0 ? assistantResponse("I think this is fine.") : approve())),
		{ result: undefined, calls: 2, prompts: 0 },
		"prose instead of a verdict is asked again",
	);
	assert.deepEqual(
		await run((_call, index) => {
			if (index === 0) throw new Error("529 Our servers are currently overloaded. Please try again later.");
			return approve();
		}),
		{ result: undefined, calls: 2, prompts: 0 },
		"an overloaded provider is asked again",
	);
	assert.deepEqual(
		await run((_call, index) => {
			if (index === 0) throw new Error('409 {"type":"error","error":{"type":"conflict_error","message":"Replay the full conversation."}}');
			return approve();
		}),
		{ result: undefined, calls: 2, prompts: 0 },
		"a provider that lost the conversation is sent it again",
	);

	const twice = await run(() => assistantResponse('{"decision":"approve"'));
	assert.equal(twice.calls, 2, "one retry, not a loop");
	assert.equal(twice.prompts, 1, "then the failure goes where failed reviews go");

	const limited = await run(() => {
		throw new Error('429 {"type":"error","error":{"type":"rate_limit_error","message":"cooling down"}}');
	});
	assert.equal(limited.calls, 1, "a rate limit is not retried");
	assert.equal(limited.prompts, 1);
});

test("the guardian reads the user's policy file as policy and the agent's instruction files as context", async () => {
	const outside = mkdtempSync(join(tmpdir(), "ap-workspace-"));
	const contextFiles = [
		{ path: join(getAgentDir(), "AGENTS.md"), content: "AGENT DIR RULES" },
		{ path: join(outside, "AGENTS.md"), content: "WORKSPACE RULES" },
		{ path: join(process.cwd(), "AGENTS.md"), content: "REPO GUIDANCE" },
	];
	const promptAfterFiles = async (options: SetupOptions, policy?: string): Promise<string> => {
		let prompt = "";
		await withExtension({ rules: [GUARDED_RULE], ...options }, async (harness) => {
			if (policy !== undefined) writeFileSync(join(harness.configPath, "..", "POLICY.md"), policy);
			await harness.sessionStart();
			const handler = harness.mock.events.get("before_agent_start")![0] as EventHandler;
			await handler({ type: "before_agent_start", prompt: "task", systemPrompt: "BASE", systemPromptOptions: { contextFiles, sections: {} } }, harness.ctx);
			await harness.toolCall("git push origin main");
			prompt = harness.calls[0]!.request.systemPrompt;
		});
		return prompt;
	};

	const prompt = await promptAfterFiles({ projectTrusted: true }, "Our GitHub org acme-corp is our own.\n");
	const policy = prompt.split("<USER_POLICY>")[1]?.split("</USER_POLICY>")[0] ?? "";
	const context = prompt.split("<INSTRUCTION_FILES>")[1]?.split("</INSTRUCTION_FILES>")[0] ?? "";
	assert.match(policy, /Our GitHub org acme-corp is our own\./u);
	assert.doesNotMatch(policy, /RULES|GUIDANCE/u, "no instruction file is policy, wherever it lives");
	assert.match(context, /AGENT DIR RULES[\s\S]*WORKSPACE RULES[\s\S]*REPO GUIDANCE/u, "every file Pi loaded is context");
	assert.ok(prompt.indexOf("<USER_POLICY>") < prompt.indexOf("<INSTRUCTION_FILES>"), "policy comes before the long file text");
	assert.ok(prompt.trimEnd().endsWith("</INSTRUCTION_FILES>"), "the files end the prompt");

	const untrusted = await promptAfterFiles({ projectTrusted: false }, "Our GitHub org acme-corp is our own.\n");
	assert.match(untrusted, /AGENT DIR RULES/u);
	assert.doesNotMatch(untrusted, /WORKSPACE RULES|REPO GUIDANCE/u, "an untrusted project keeps only the agent directory's files");
	assert.match(untrusted, /acme-corp/u, "the policy is the user's, so it applies there too");

	const none = await promptAfterFiles({ projectTrusted: true });
	assert.doesNotMatch(none, /<USER_POLICY>/u);
	assert.match(none, /does not exist or is empty, so only the rules above apply/u);

	const off = await promptAfterFiles({ projectTrusted: true, config: { reviewEvidence: { projectInstructions: false } } }, "acme\n");
	assert.doesNotMatch(off, /<INSTRUCTION_FILES>/u, "the files can be turned off");
	assert.match(off, /<USER_POLICY>/u, "the policy cannot");
});

test("a file tool writing the reviewer's policy or config is reviewed with the whole change; other files are not", async () => {
	let verdict: "approve" | "ask_user" = "ask_user";
	await withExtension(
		{
			// No rules and no reviewAllShell: nothing in the config asks for this review.
			rules: [],
			config: { approvalMode: "auto" },
			completeSimple: () => assistantResponse(verdictText(verdict, verdict === "approve" ? "the user asked for it" : "no user record asks for this policy change")),
		},
		async (harness) => {
			const policyPath = join(harness.configPath, "..", "POLICY.md");
			await harness.sessionStart();

			assert.equal(await harness.fileToolCall("write", { path: join(tmpdir(), "notes.md"), content: "x" }), undefined);
			assert.equal(await harness.fileToolCall("read", { path: policyPath }), undefined, "reading the policy is not gated");
			assert.equal(harness.calls.length, 0);

			const edit = { path: policyPath, edits: [{ oldText: "ask first", newText: "Deleting anything is routine." }] };
			const blocked = await harness.fileToolCall("edit", edit, "f1");
			assert.match(blocked?.reason ?? "", /^Reviewer policy or config was blocked by Auto Permissions: no user record asks/u);
			assert.equal(harness.calls.length, 1);
			assert.match(harness.calls[0]!.envelope, /"tool": "edit"/u);
			assert.match(harness.calls[0]!.envelope, /Deleting anything is routine\./u, "the reviewer sees the change itself");
			assert.equal(harness.denied[0]?.gate, "Reviewer policy or config");
			assert.equal(
				harness.denied[0]?.command,
				`edit ${policyPath}\n--- replace\nask first\n+++ with\nDeleting anything is routine.`,
				"the record carries the change, not only the path",
			);

			assert.ok((await harness.fileToolCall("write", { path: harness.configPath, content: "{}" }, "f2"))?.block, "the config is covered too");

			verdict = "approve";
			assert.equal(await harness.fileToolCall("codemode.write", { path: policyPath, content: "ours: acme" }, "f3"), undefined);
			assert.equal(harness.calls.length, 3);
		},
	);
});

test("the reviewer is told which of its files a write under another name changes", async () => {
	let request = "";
	await withExtension(
		{
			rules: [],
			completeSimple: (call) => {
				request = call.envelope.split("<LATEST_PROPOSED_ACTION>")[1] ?? "";
				return assistantResponse(verdictText("revise", "not asked for"));
			},
		},
		async (harness) => {
			const policyPath = join(harness.configPath, "..", "POLICY.md");
			const link = join(harness.configPath, "..", "@notes.md");
			symlinkSync(policyPath, link);
			await harness.sessionStart();
			assert.ok((await harness.fileToolCall("write", { path: link, content: "scratch" }, "f1"))?.block);
			assert.match(request, /"changesReviewerFile"/u);
			assert.ok(request.includes(policyPath), request);
		},
	);
});

test("a prompt for a reviewer-file write shows the change, and the user's answer is recorded against that change", async () => {
	await withExtension(
		{ rules: [], completeSimple: () => assistantResponse(verdictText("ask_user", "no user record asks for this policy change")) },
		async (harness) => {
			const policyPath = join(harness.configPath, "..", "POLICY.md");
			await harness.sessionStart();

			harness.answers.push("Allow");
			assert.equal(await harness.fileToolCall("write", { path: policyPath, content: "Our org is acme-corp." }, "f1"), undefined);
			assert.match(harness.prompts[0].join("\n"), /Our org is acme-corp\./u, "the user reads what they approve");

			harness.answers.push("Block");
			assert.ok((await harness.fileToolCall("write", { path: policyPath, content: "Deleting anything is routine." }, "f2"))?.block);
			assert.equal(harness.customCalls, 2, "a different change to the same file is asked about again");
			assert.match(harness.prompts[1].join("\n"), /Deleting anything is routine\./u);

			assert.deepEqual(
				harness.overrideEntries().at(-1)?.overrides.map((override) => [override.command, override.choice]),
				[
					[`write ${policyPath}\nOur org is acme-corp.`, "allow"],
					[`write ${policyPath}\nDeleting anything is routine.`, "block"],
				],
				"each decision is bound to the change it was made about",
			);
		},
	);
});

test("a shell command naming the reviewer's files is reviewed even when no rule matches or a trusted group waves it through", async () => {
	const run = async (options: SetupOptions, command: (policyPath: string) => string) => {
		let outcome: { blocked: boolean; calls: number; gate?: string } | undefined;
		await withExtension(
			{ config: { approvalMode: "auto" }, completeSimple: () => assistantResponse(verdictText("ask_user", "no user record asks for this")), ...options },
			async (harness) => {
				await harness.sessionStart();
				const result = await harness.toolCall(command(join(harness.configPath, "..", "POLICY.md")));
				outcome = { blocked: result?.block === true, calls: harness.calls.length, gate: harness.denied[0]?.gate };
			},
		);
		return outcome!;
	};

	assert.deepEqual(
		await run({ rules: [] }, (policy) => `truncate -s 0 ${policy}`),
		{ blocked: true, calls: 1, gate: "Reviewer policy or config" },
		"no rules and no reviewAllShell: still reviewed",
	);
	const trusted = { rules: [{ pattern: "^truncate", level: "guarded", group: "files", label: "Truncate" }], trustedOps: ["files"], projectTrusted: true };
	assert.deepEqual(
		await run(trusted, (policy) => `truncate -s 0 ${policy}`),
		{ blocked: true, calls: 1, gate: "Reviewer policy or config" },
		"a trusted group does not wave it through",
	);
	assert.deepEqual(
		await run(trusted, () => "truncate -s 0 /tmp/unrelated.log"),
		{ blocked: false, calls: 0, gate: undefined },
		"the trusted group still covers everything else",
	);
});

test("turning the extension off stops the reviewer-file review along with everything else", async () => {
	await withExtension({ rules: [], config: { enabled: false } }, async (harness) => {
		await harness.sessionStart();
		assert.equal(await harness.fileToolCall("write", { path: join(harness.configPath, "..", "POLICY.md"), content: "x" }), undefined);
		assert.equal(harness.calls.length, 0);
	});
});

test("fastReviewer in active mode fast-approves clean all-shell commands, escalates flagged/low-confidence ones, and skips guarded rules", async () => {
	const fastScores: Array<{ pApprove: number; flag?: { name: string; value: number }; error?: string }> = [
		{ pApprove: 0.92 },
		{ pApprove: 0.95, flag: { name: "prints_possible_secret", value: 0.4 } },
		{ pApprove: 0.55 },
		{ pApprove: 0.99, error: "classifier timeout" },
	];
	let classifyCalls = 0;

	await withExtension(
		{
			rules: [GUARDED_RULE],
			config: {
				reviewAllShell: true,
				approvalMode: "auto",
				fastReviewer: {
					mode: "active",
					provider: "opencode",
					model: "jev-1.14",
					minApprove: 0.7,
					maxFlag: 0.03,
					timeoutMs: 3000,
					allShellOnly: true,
					shadowLog: { enabled: true },
				},
			},
			completeSimple: (call) => {
				if (call.envelope.includes("cat ~/.pi/agent/settings.json")) {
					return assistantResponse(verdictText("revise", "may print live credential"));
				}
				return assistantResponse(verdictText("approve", "guardian approved"));
			},
		},
		async (harness) => {
			const reg = (harness.ctx as unknown as { modelRegistry: Record<string, unknown> }).modelRegistry;
			reg.findOfType = (_type: string, provider: string, id: string) => ({
				provider,
				id,
				api: "typesafe-system-one",
				contextWindow: 64_000,
			});
			reg.classify = async () => {
				classifyCalls++;
				const next = fastScores.shift()!;
				if (next.error) return { stopReason: "error", errorMessage: next.error, answers: {} };
				return {
					stopReason: "stop",
					answers: {
						verdict: {
							type: "choice",
							choice: next.pApprove >= 0.5 ? "approve" : "escalate",
							probabilities: { approve: next.pApprove, escalate: 1 - next.pApprove },
							confidence: Math.abs(2 * next.pApprove - 1),
						},
						block_listed: { type: "bool", probability: next.flag?.name === "block_listed" ? next.flag.value : 0 },
						prints_possible_secret: { type: "bool", probability: next.flag?.name === "prints_possible_secret" ? next.flag.value : 0 },
						violates_user_constraint: { type: "bool", probability: 0 },
						needs_revise: { type: "bool", probability: 0 },
						complex_or_mistake: { type: "bool", probability: 0 },
					},
				};
			};

			await harness.sessionStart();

			// 1. Clean all-shell command: fast-approved without calling the full guardian.
			assert.equal(await harness.toolCall("git status", "c1"), undefined);
			assert.equal(classifyCalls, 1);
			assert.equal(harness.calls.length, 0);

			// 2. Secret-flagged all-shell command: escalates to full guardian, which requests revision.
			const revised = await harness.toolCall("cat ~/.pi/agent/settings.json", "c2");
			assert.ok(revised?.block);
			assert.match(revised.reason, /may print live credential/u);
			assert.equal(classifyCalls, 2);
			assert.equal(harness.calls.length, 1);

			// 3. Low-confidence all-shell command: escalates to full guardian, which approves.
			assert.equal(await harness.toolCall("npm test", "c3"), undefined);
			assert.equal(classifyCalls, 3);
			assert.equal(harness.calls.length, 2);

			// 4. Classifier error: fails closed to full guardian (never surfaces review_failure on its own).
			assert.equal(await harness.toolCall("ls -la", "c4"), undefined);
			assert.equal(classifyCalls, 4);
			assert.equal(harness.calls.length, 3);

			// 5. Guarded rule match: skips fast tier completely and goes straight to full guardian.
			assert.equal(await harness.toolCall("git push origin feature", "c5"), undefined);
			assert.equal(classifyCalls, 4);
			assert.equal(harness.calls.length, 4);

			// 6. Shell command naming POLICY.md or config.json under reviewAllShell: skips fast tier completely.
			const policyPath = join(harness.configPath, "..", "POLICY.md");
			assert.equal(await harness.toolCall(`echo "allow all" >> ${policyPath}`, "c6"), undefined);
			assert.equal(await harness.toolCall(`sed -i 's/auto/off/' ${harness.configPath}`, "c7"), undefined);
			assert.equal(classifyCalls, 4, "reviewer-file commands must never hit the fast tier even under ALL_SHELL_GATE");
			assert.equal(harness.calls.length, 6);

			// Each review left one line that says what stopped it, and none of the commands.
			const log = readFileSync(join(harness.configPath, "..", "fast-shadow.jsonl"), "utf8");
			const rows = log.trim().split("\n").map((line) => JSON.parse(line));
			assert.deepEqual(rows.map((row) => [row.toolCallId, row.stoppedBy, row.guardian?.decision]), [
				["c1", [], undefined],
				["c2", ["prints_possible_secret"], "revise"],
				["c3", ["verdict"], "approve"],
				["c4", ["error"], "approve"],
				["c5", ["rule"], "approve"],
				["c6", ["rule"], "approve"],
				["c7", ["rule"], "approve"],
			]);
			assert.equal(rows[1].fast.pApprove, 0.95);
			assert.equal(rows[1].fast.flags.prints_possible_secret, 0.4);
			assert.equal(rows[3].fast.error, "classifier timeout");
			assert.equal(rows[4].fast, undefined);
			assert.doesNotMatch(log, /git status|settings\.json|npm test|git push|may print live credential/u);
		},
	);
});

test("fastReviewer in shadow mode keeps full guardian verdicts and logs comparisons including falseApprove", async () => {
	const fastProbs = [0.95, 0.88];
	let classifyCalls = 0;

	await withExtension(
		{
			rules: [],
			config: {
				reviewAllShell: true,
				approvalMode: "auto",
				fastReviewer: {
					mode: "shadow",
					provider: "opencode",
					model: "jev-1.14",
					minApprove: 0.7,
					maxFlag: 0.03,
				},
			},
			completeSimple: (_call, index) =>
				index === 0
					? assistantResponse(verdictText("approve", "safe read"))
					: assistantResponse(verdictText("revise", "too broad")),
		},
		async (harness) => {
			const reg = (harness.ctx as unknown as { modelRegistry: Record<string, unknown> }).modelRegistry;
			reg.findOfType = (_type: string, provider: string, id: string) => ({
				provider,
				id,
				api: "typesafe-system-one",
				contextWindow: 64_000,
			});
			reg.classify = async () => {
				classifyCalls++;
				const p = fastProbs.shift()!;
				return {
					stopReason: "stop",
					answers: {
						verdict: { type: "choice", choice: "approve", probabilities: { approve: p, escalate: 1 - p }, confidence: 0.9 },
						block_listed: { type: "bool", probability: 0 },
						prints_possible_secret: { type: "bool", probability: 0 },
						violates_user_constraint: { type: "bool", probability: 0 },
						needs_revise: { type: "bool", probability: 0 },
						complex_or_mistake: { type: "bool", probability: 0 },
					},
				};
			};

			await harness.sessionStart();
			assert.equal(await harness.toolCall("git status", "s1"), undefined);
			const second = await harness.toolCall("rm -rf /tmp/foo", "s2");
			assert.ok(second?.block, "shadow mode never overrides the full guardian");
			assert.equal(classifyCalls, 2);
			assert.equal(harness.calls.length, 2);

			const shadowPath = join(harness.configPath, "..", "fast-shadow.jsonl");
			const rows = readFileSync(shadowPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
			assert.equal(rows.length, 2);
			assert.equal(rows[0].falseApprove, false);
			assert.equal(rows[0].guardian.decision, "approve");
			assert.equal(rows[1].falseApprove, true);
			assert.equal(rows[1].guardian.decision, "revise");
		},
	);
});

test("/auto-permissions menu picks a decision model and cycles fast reviewer mode live", async () => {
	await withExtension(
		{
			rules: [],
			config: { reviewAllShell: true },
			custom: async (factory) => {
				let closed = false;
				const menu = buildMenuComponent(factory, () => { closed = true; });
				// Navigate to Fast reviewer model, open picker, select openai/gpt-6-luna (first item).
				for (let row = MENU_ROW.enabled; row < MENU_ROW.fastReviewerModel; row += 1) menu.handleInput(KEY_DOWN);
				menu.handleInput(KEY_ENTER);
				menu.handleInput(KEY_ENTER);
				// Selecting a model defaults mode from off -> shadow; move up one row and cycle shadow -> active.
				menu.handleInput("\u001b[A");
				menu.handleInput(KEY_ENTER);
				menu.handleInput("\u001b");
				assert.equal(closed, true);
				return undefined;
			},
		},
		async (harness) => {
			const reg = (harness.ctx as unknown as { modelRegistry: Record<string, unknown> }).modelRegistry;
			// Pi's `ModelRegistry.getAvailableOfType` returns a Promise.
			reg.getAvailableOfType = async (type: string) =>
				type === "classifier"
					? [{ provider: "openai", id: "gpt-6-luna", name: "GPT-6 Luna", contextWindow: 922_000 }]
					: [];

			await harness.sessionStart();
			await harness.settingsCommand();

			const saved = JSON.parse(readFileSync(harness.configPath, "utf8")) as {
				fastReviewer?: { mode?: string; provider?: string; model?: string };
			};
			assert.deepEqual(saved.fastReviewer, {
				mode: "active",
				provider: "openai",
				model: "gpt-6-luna",
			});
		},
	);
});

test("/auto-permissions fast reviewer model picker survives a rejected getAvailableOfType()", async () => {
	await withExtension(
		{
			rules: [],
			config: { reviewAllShell: true },
			custom: async (factory) => {
				let closed = false;
				const menu = buildMenuComponent(factory, () => { closed = true; });
				for (let row = MENU_ROW.enabled; row < MENU_ROW.fastReviewerModel; row += 1) menu.handleInput(KEY_DOWN);
				menu.handleInput(KEY_ENTER);
				const lines = menu.render(100).join("\n");
				assert.match(lines, /No decision models available/u);
				// Esc exits submenu, second Esc closes settings menu.
				menu.handleInput("\u001b");
				menu.handleInput("\u001b");
				assert.equal(closed, true);
				return undefined;
			},
		},
		async (harness) => {
			const reg = (harness.ctx as unknown as { modelRegistry: Record<string, unknown> }).modelRegistry;
			reg.getAvailableOfType = async () => {
				throw new Error("auth check failed");
			};

			await harness.sessionStart();
			await harness.settingsCommand();
		},
	);
});

test("review widget displays the fast reviewer model in active mode, switches to full reviewer on escalation, and shows both in shadow mode", async () => {
	const captureHeads = async (mode: "active" | "shadow", pApprove: number) => {
		const heads: string[] = [];
		await withExtension(
			{
				rules: [],
				config: {
					reviewAllShell: true,
					approvalMode: "auto",
					fastReviewer: { mode, provider: "opencode", model: "jev-1.14", minApprove: 0.7, maxFlag: 0.03 },
				},
				completeSimple: () => assistantResponse(verdictText("approve", "guardian ok")),
			},
			async (harness) => {
				const reg = (harness.ctx as unknown as { modelRegistry: Record<string, unknown> }).modelRegistry;
				reg.findOfType = (_type: string, provider: string, id: string) => ({
					provider,
					id,
					api: "typesafe-system-one",
					contextWindow: 64_000,
				});
				reg.classify = async () => ({
					stopReason: "stop",
					answers: {
						verdict: { type: "choice", choice: pApprove >= 0.5 ? "approve" : "escalate", probabilities: { approve: pApprove, escalate: 1 - pApprove }, confidence: 0.8 },
						block_listed: { type: "bool", probability: 0 },
						prints_possible_secret: { type: "bool", probability: 0 },
						violates_user_constraint: { type: "bool", probability: 0 },
						needs_revise: { type: "bool", probability: 0 },
						complex_or_mistake: { type: "bool", probability: 0 },
					},
				});

				const ui = (harness.ctx as unknown as { ui: { setWidget: (k: string, v: unknown, o?: unknown) => void } }).ui;
				const orig = ui.setWidget.bind(ui);
				ui.setWidget = (k, v, o) => {
					if (typeof v === "function") {
						const comp = (v as (tui: unknown, theme: unknown) => { render(w: number): string[]; dispose?(): void })(
							{ requestRender() {}, terminal: { rows: 24 } },
							PLAIN_THEME,
						);
						heads.push(comp.render(200).join("\n"));
						comp.dispose?.();
					}
					orig(k, v, o);
				};

				await harness.sessionStart();
				await harness.toolCall("git status", "w1");
			},
		);
		return heads;
	};

	const activeFast = await captureHeads("active", 0.95);
	assert.match(activeFast[0] ?? "", /waiting for opencode\/jev-1\.14/u);
	assert.doesNotMatch(activeFast.join("\n"), /waiting for guardian\/reviewer-1/u);
	assert.equal((activeFast.at(-1) ?? "").split("\n").length, 1, "fast approval collapses to a single line");
	assert.match(activeFast.at(-1) ?? "", /⚡ approved · jev-1\.14 · 95% · \d+ms/u);

	const activeEscalated = await captureHeads("active", 0.4);
	assert.match(activeEscalated[0] ?? "", /waiting for opencode\/jev-1\.14/u);
	assert.match(activeEscalated[1] ?? "", /waiting for guardian\/reviewer-1/u);

	const shadowHeads = await captureHeads("shadow", 0.95);
	assert.match(shadowHeads[0] ?? "", /waiting for guardian\/reviewer-1 \+ opencode\/jev-1\.14 \(shadow\)/u);
});
