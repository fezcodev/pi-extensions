/**
 * The questionnaire over RPC: plain select and input dialogs in place of the
 * terminal dialog, with the same tool result, and none at all in a session that
 * no person answers.
 */

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { registerTool } from "../ask-user-question.ts";
import { canReachHuman, reconcileTool } from "../reconcile.ts";
import { type AskUserParams, type QuestionnaireResult, TOOL_NAME } from "../tool/schema.ts";

type Result = { content: Array<{ text: string }>; details: QuestionnaireResult };
type Execute = (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<Result>;
interface Dialog {
	method: "select" | "input";
	title: string;
	options: string[];
	placeholder?: string;
	signal: AbortSignal;
}
/** What the client answers: the row starting with (or containing) a text, a raw value, or a dismissal. */
type Reply = string | undefined | ((dialog: Dialog) => string | undefined | Promise<string | undefined>);

const row = (text: string) => (dialog: Dialog) => {
	const found = dialog.options.find((option) => option.includes(text));
	assert.ok(found, `no row with ${text} in ${JSON.stringify(dialog.options)}`);
	return found;
};

const database: AskUserParams["questions"][number] = {
	question: "Which database?",
	header: "Database",
	options: [
		{ label: "Postgres", description: "Relational" },
		{ label: "SQLite", description: "Embedded", preview: "```\nfile.db\n```" },
	],
};
const checks: AskUserParams["questions"][number] = {
	question: "Which checks?",
	header: "Checks",
	multiSelect: true,
	options: [
		{ label: "Lint", description: "Fast" },
		{ label: "Types", description: "" },
		{ label: "Tests", description: "Slow" },
	],
};

function rpcHarness(replies: Reply[]) {
	let execute: Execute | undefined;
	const dialogs: Dialog[] = [];
	const emitted: Array<{ channel: string; payload: Record<string, unknown> }> = [];
	const handlers = new Map<string, Array<(data: unknown) => void>>();
	const events = {
		emit(channel: string, payload: unknown) {
			emitted.push({ channel, payload: payload as Record<string, unknown> });
			for (const handler of handlers.get(channel) ?? []) handler(payload);
		},
		on(channel: string, handler: (data: unknown) => void) {
			handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
			return () => {};
		},
	};
	registerTool({ registerTool: (tool: { execute: Execute }) => { execute = tool.execute; }, events } as never);

	// Like pi's RPC mode: an abort resolves the open dialog with undefined.
	const open = (dialog: Dialog): Promise<string | undefined> => {
		if (dialog.signal.aborted) return Promise.resolve(undefined);
		dialogs.push(dialog);
		assert.ok(replies.length > 0, `unexpected dialog: ${dialog.title}`);
		const reply = replies.shift();
		return new Promise((resolve, reject) => {
			dialog.signal.addEventListener("abort", () => resolve(undefined), { once: true });
			Promise.resolve(typeof reply === "function" ? reply(dialog) : reply).then(resolve, reject);
		});
	};
	const ctx = {
		hasUI: true,
		mode: "rpc",
		ui: {
			custom: () => assert.fail("custom() renders nothing over RPC"),
			select: (title: string, options: string[], opts: { signal: AbortSignal }) =>
				open({ method: "select", title, options, signal: opts.signal }),
			input: (title: string, placeholder: string, opts: { signal: AbortSignal }) =>
				open({ method: "input", title, options: [], placeholder, signal: opts.signal }),
		},
	};
	const ask = (questions: AskUserParams["questions"], signal?: AbortSignal) => execute!("call", { questions }, signal, undefined, ctx);
	const askId = () => emitted.find((e) => e.channel === "hank:ask-user:prompt")?.payload.id as string;
	return { ask, askId, dialogs, emitted, events };
}

/** A dialog the client never answers. */
const unanswered = () => new Promise<undefined>(() => {});
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a questionnaire is walked one dialog at a time and returns the terminal's result", async () => {
	const h = rpcHarness([row("SQLite"), row("Lint"), row("Tests"), row("Done"), row("Type something."), "  on Friday "]);
	const when = { ...database, question: "When?" };
	const result = await h.ask([database, checks, when]);

	assert.deepEqual(result.details, {
		cancelled: false,
		rpc: true,
		answers: [
			{ questionIndex: 0, question: "Which database?", answer: "SQLite", custom: false, preview: "```\nfile.db\n```" },
			{ questionIndex: 1, question: "Which checks?", answer: "Lint, Tests", custom: false, selected: ["Lint", "Tests"] },
			{ questionIndex: 2, question: "When?", answer: "on Friday", custom: true },
		],
	});
	assert.equal(
		result.content[0].text,
		'User has answered your questions: "Which database?"="SQLite". "Which checks?"="Lint, Tests". "When?"="on Friday" (typed by the user). You can now continue with the user\'s answers in mind.',
	);
	assert.deepEqual(h.emitted.filter((e) => e.channel === "hank:ask-user:blocked").map((e) => e.payload.active), [true, false]);
});

test("a single select has the wording T3 Code lays out: title, numbered lines, and the follow-up it answers itself", async () => {
	const h = rpcHarness([row("Type something."), "both"]);
	await h.ask([database]);
	assert.equal(h.dialogs[0].title, "[Database] Which database?\n\n--- 2. SQLite preview ---\n```\nfile.db\n```");
	assert.deepEqual(h.dialogs[0].options, ["1. Postgres — Relational", "2. SQLite — Embedded", "3. Type something."]);
	// T3 Code matches this prefix and an empty placeholder.
	assert.ok(h.dialogs[1].title.startsWith("[Database] Which database?\n\n1. Postgres — Relational\n2. SQLite — Embedded\n\n"));
	assert.equal(h.dialogs[1].placeholder, "");
});

test("text a client returns in place of a row is a typed answer, never a guessed option", async () => {
	const answer = async (question: AskUserParams["questions"][number], reply: string) => {
		const [given] = (await rpcHarness([reply]).ask([question])).details.answers;
		return [given.answer, given.custom, given.selected];
	};
	assert.deepEqual(await answer(database, "MySQL, like staging"), ["MySQL, like staging", true, undefined]);
	assert.deepEqual(await answer(database, "2"), ["2", true, undefined], "a bare number may be the answer itself");
	assert.deepEqual(await answer(database, "SQLite"), ["SQLite", false, undefined], "an option's own label is that option");
	assert.deepEqual(await answer(checks, "3, 1"), ["Lint, Tests", false, ["Lint", "Tests"]], "the dialog asks for numbers here");
	const versions = { ...checks, options: ["2", "3", "4"].map((label) => ({ label, description: "" })) };
	assert.deepEqual(await answer(versions, "1, 3"), ["2, 4", false, ["2", "4"]], "row numbers win over labels that are numbers");
	assert.deepEqual(await answer(checks, "Types"), ["Types", false, ["Types"]]);
	assert.deepEqual(await answer(checks, "1, 9"), ["1, 9", true, ["1, 9"]], "a number that names no row is text");
});

test("multi-select rows toggle, typed text joins the checked rows, and Done alone means none", async () => {
	const h = rpcHarness([row("Lint"), row("Types"), row("Lint"), row("Type something."), "the docs build"]);
	const result = await h.ask([checks]);
	assert.deepEqual(h.dialogs[2].options, [
		"[x] 1. Lint — Fast",
		"[x] 2. Types",
		"[ ] 3. Tests — Slow",
		"4. Type something.",
		"Done (2 checked)",
	]);
	assert.deepEqual(result.details.answers[0].selected, ["Types", "the docs build"]);
	assert.equal(result.details.answers[0].custom, true);

	const none = await rpcHarness([row("Done (none of these)")]).ask([checks]);
	assert.deepEqual(none.details.answers[0].selected, []);
	assert.match(none.content[0].text, /none: the user submitted with no options checked/);
});

test("leaving the text field goes back to the options, with the checked rows kept", async () => {
	const one = await rpcHarness([row("Type something."), undefined, row("Postgres")]).ask([database]);
	assert.equal(one.details.answers[0].answer, "Postgres");
	const many = await rpcHarness([row("Tests"), row("Type something."), "", row("Done")]).ask([checks]);
	assert.deepEqual(many.details.answers[0].selected, ["Tests"]);
});

test("dismissing a later dialog declines and keeps the answers already given", async () => {
	for (const dismissal of [undefined, "", 7 as never]) {
		const h = rpcHarness([row("Postgres"), dismissal]);
		const result = await h.ask([database, checks, database]);
		assert.equal(h.dialogs.length, 2, "nothing is asked after a dismissal");
		assert.equal(result.details.cancelled, true);
		assert.deepEqual(result.details.answers.map((a) => a.answer), ["Postgres"]);
		assert.match(result.content[0].text, /^User declined to answer questions\. Before declining, the user answered: "Which database\?"="Postgres"\.$/);
	}
});

test("an abort closes the open dialog, keeps earlier answers and asks nothing more", async () => {
	const before = new AbortController();
	before.abort();
	const never = rpcHarness([]);
	assert.equal((await never.ask([database], before.signal)).details.cancelled, true);
	assert.equal(never.dialogs.length, 0);

	for (const replies of [[row("Postgres"), unanswered], [row("Postgres"), row("Type something."), unanswered]]) {
		const h = rpcHarness(replies);
		const controller = new AbortController();
		const pending = h.ask([database, checks], controller.signal);
		await settle();
		controller.abort();
		const result = await pending;
		assert.equal(h.dialogs.at(-1)!.signal.aborted, true, "pi is told to drop the dialog");
		assert.equal(result.details.cancelled, true);
		assert.deepEqual(result.details.answers.map((a) => a.answer), ["Postgres"]);
	}
});

test("a client that answers by itself cannot keep a question open forever", async () => {
	const always = rpcHarness(Array.from({ length: 200 }, () => (dialog: Dialog) => dialog.options[0]));
	assert.equal((await always.ask([checks])).details.cancelled, true);
	assert.ok(always.dialogs.length <= 50);
});

test("a remote answer or decline settles an RPC questionnaire too", async () => {
	const h = rpcHarness([row("Postgres"), unanswered]);
	const pending = h.ask([database, checks]);
	await settle();
	h.events.emit("hank:ask-user:answer", { id: h.askId(), answers: [{ choice: "SQLite" }, { choices: [] }] });
	const result = await pending;
	assert.equal(result.details.cancelled, false);
	assert.deepEqual(result.details.answers.map((a) => a.answer), ["SQLite", ""]);
	assert.equal(h.emitted.at(-1)?.payload.remote, true);

	const declined = rpcHarness([row("Postgres"), unanswered]);
	const open = declined.ask([database, checks]);
	await settle();
	declined.events.emit("hank:ask-user:answer", { id: declined.askId(), cancelled: true });
	assert.deepEqual((await open).details.answers.map((a) => a.answer), ["Postgres"]);

	const early = rpcHarness([]);
	early.events.on("hank:ask-user:prompt", (p) => {
		early.events.emit("hank:ask-user:answer", { id: (p as { id: string }).id, answers: [{ choice: "Postgres" }] });
	});
	assert.equal((await early.ask([database])).details.answers[0].answer, "Postgres", "answered before the first dialog opens");
});

afterEach(() => {
	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.PI_AUTO_PERMISSIONS_UNATTENDED;
});

function reconciled(ctx: { hasUI: boolean; mode: string }) {
	let active = ["bash", TOOL_NAME];
	const available: unknown[] = [];
	const pi = {
		getActiveTools: () => active,
		setActiveTools: (next: string[]) => { active = next; },
		events: { emit: (_channel: string, payload: { available: boolean }) => available.push(payload.available) },
	};
	reconcileTool(pi as never, ctx as never);
	return { active, available };
}

test("a subagent child over RPC never has the tool, and never opens a dialog", async () => {
	const rpc = { hasUI: true, mode: "rpc" } as const;
	assert.equal(canReachHuman(rpc, {}), true, "a person's own RPC client");
	assert.equal(canReachHuman({ hasUI: true, mode: "tui" }, { PI_SUBAGENT_CHILD: "1" }), true, "the terminal is unchanged");

	process.env.PI_SUBAGENT_CHILD = "1";
	assert.deepEqual(reconciled(rpc), { active: ["bash"], available: [false] });

	// The backstop, should a call reach the tool anyway.
	const h = rpcHarness([]);
	const result = await h.ask([database]);
	assert.equal(result.details.error, "no_ui");
	assert.deepEqual([h.dialogs.length, h.emitted.length], [0, 0], "nothing is asked or announced");
});

test("an unattended RPC session keeps the tool, so plan mode adds no fallback, but a call asks nothing", async () => {
	process.env.PI_AUTO_PERMISSIONS_UNATTENDED = "1";
	assert.deepEqual(reconciled({ hasUI: true, mode: "rpc" }), { active: ["bash", TOOL_NAME], available: [true] });

	const h = rpcHarness([]);
	const result = await h.ask([database]);
	assert.equal(result.details.error, "no_custom_ui");
	assert.match(result.content[0].text, /do NOT treat this as a decline/);
	assert.deepEqual([h.dialogs.length, h.emitted.length], [0, 0], "nothing is asked or announced");
});
