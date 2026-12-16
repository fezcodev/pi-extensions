import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockContext, createMockPi } from "../../../test/support/mock-pi.ts";
import statuslineExtension from "../index.ts";
import {
	extractWorktreePaths,
	extractWorktreePathsFromEntries,
	extractWorktreePathsFromToolCall,
	buildPullRequestQuery,
	classifyLookupFailure,
	isPullRequestAction,
	PR_ABSENT_INTERVAL_MS,
	PR_DORMANT_AFTER_MS,
	PR_EVENT_SETTLE_MS,
	PR_FAILURE_INTERVAL_MS,
	PR_IDLE_AFTER_MS,
	PR_IDLE_INTERVAL_MS,
	PR_MIN_INTERVAL_MS,
	PR_NUDGE_DELAY_MS,
	PR_PENDING_FAST_FOR_MS,
	PR_PENDING_INTERVAL_MS,
	PR_PENDING_MAX_INTERVAL_MS,
	PR_PENDING_SLOW_FOR_MS,
	PR_PENDING_SLOW_INTERVAL_MS,
	PR_POLL_TICK_MS,
	PR_RATE_LIMIT_BACKOFF_MS,
	PR_SETTLED_INTERVAL_MS,
	PR_STREAMED_PENDING_INTERVAL_MS,
	PR_STREAMED_SETTLED_INTERVAL_MS,
	PR_UNPUBLISHED_INTERVAL_MS,
	PR_UNSUPPORTED_RETRY_MS,
	parseGitStatus,
	parsePullRequestResponse,
	readGhStackState,
	readWorktreeMetadata,
	SessionWorktreeTracker,
	selectPullRequest,
	worktreeRootNeedles,
} from "../worktrees.ts";

const WORKTREE_ROOT = "/home/hank/repos/worktrees";
const HOME = "/home/hank";

const HEAD_OID = "0123456789abcdef0123456789abcdef01234567";
const NEXT_OID = "89abcdef0123456789abcdef0123456789abcdef";

function gitStatusOutput(
	branch: string,
	behind = 0,
	dirty = false,
	options: { ahead?: number; head?: string; upstream?: string } = {},
): string {
	const lines = [
		`# branch.oid ${options.head ?? HEAD_OID}`,
		`# branch.head ${branch}`,
		`# branch.upstream ${options.upstream ?? `origin/${branch}`}`,
		`# branch.ab +${options.ahead ?? 0} -${behind}`,
	];
	if (dirty) lines.push("? untracked.txt");
	return `${lines.join("\n")}\n`;
}

async function fixtureWorktree(
	name = "feature-statusline",
	branch = "feature/statusline",
	existingRoot?: string,
): Promise<{ root: string; path: string; gitDir: string }> {
	const root = existingRoot ?? (await mkdtemp(join(tmpdir(), "pi-statusline-worktrees-")));
	const path = join(root, "home", "repos", "worktrees", name);
	const gitDir = join(root, "pi-extensions", ".git", "worktrees", name);
	await mkdir(path, { recursive: true });
	await mkdir(gitDir, { recursive: true });
	await writeFile(join(path, ".git"), `gitdir: ${gitDir}\n`);
	await writeFile(join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`);
	return { root, path, gitDir };
}

interface FakeNode {
	number: number;
	state: string;
	url?: string;
	headRefOid?: string;
	rollup?: string | null;
}

/** Serves `gh api graphql` from a branch -> PRs map, recording each call's branches. */
function fakeGitHub(prs: Map<string, FakeNode[]>) {
	const calls: string[][] = [];
	let fail: boolean | string = false;
	const respond = (args: string[]) => {
		const branches = args.flatMap((arg) => /^b\d+=(.*)$/s.exec(arg)?.[1] ?? []);
		calls.push(branches);
		if (fail) return { stdout: "", stderr: fail === true ? "HTTP 502" : fail, code: 1, killed: false, truncated: false };
		const repository = Object.fromEntries(
			branches.map((branch, index) => [
				`b${index}`,
				{
					nodes: (prs.get(branch) ?? []).map((node) => ({
						number: node.number,
						state: node.state,
						url: node.url ?? `https://github.com/hank-warren/pi-extensions/pull/${node.number}`,
						headRefOid: node.headRefOid ?? HEAD_OID,
						commits: {
							nodes: [{ commit: { statusCheckRollup: node.rollup ? { state: node.rollup } : null } }],
						},
					})),
				},
			]),
		);
		return { stdout: JSON.stringify({ data: { repository } }), stderr: "", code: 0, killed: false, truncated: false };
	};
	return {
		calls,
		respond,
		/** True fails with a generic error; a string fails with that stderr. */
		setFailing(value: boolean | string) {
			fail = value;
		},
	};
}

type Status = { ahead?: number; head?: string; upstream?: string };

/** A tracker as one pi process would build it, over a host cache directory shared with its siblings. */
function session(
	fixture: { root: string },
	github: ReturnType<typeof fakeGitHub>,
	options: { now: () => number; cacheDir?: string; status?: () => Status; beforeGh?: () => Promise<void> },
): SessionWorktreeTracker {
	return new SessionWorktreeTracker({
		worktreeRoot: join(fixture.root, "home", "repos", "worktrees"),
		home: join(fixture.root, "home"),
		cacheDir: options.cacheDir ?? join(fixture.root, "cache"),
		now: options.now,
		exec: async (command, args) => {
			if (command === "git") {
				const status = options.status?.() ?? {};
				return { stdout: gitStatusOutput("feature/statusline", 0, false, status), stderr: "", code: 0, killed: false, truncated: false };
			}
			await options.beforeGh?.();
			return github.respond(args);
		},
	});
}

async function eventually(condition: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 400 && !condition(); attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.ok(condition(), "condition never became true");
}

test("extractWorktreePaths finds conventional worktrees in nested tool inputs", () => {
	assert.deepEqual(
		extractWorktreePaths(
			{
				path: "/home/hank/repos/worktrees/fix-alerts/playbook.yml",
				command: "cd $HOME/repos/worktrees/feature-statusline && npm test",
				nested: ["~/repos/worktrees/fix-alerts/README.md"],
			},
			WORKTREE_ROOT,
			HOME,
		),
		[
			"/home/hank/repos/worktrees/feature-statusline",
			"/home/hank/repos/worktrees/fix-alerts",
		],
	);
});

test("worktree extraction follows the configured root instead of the legacy hardcoded one", () => {
	const custom = "/home/hank/code/trees";
	assert.deepEqual(worktreeRootNeedles(custom, HOME), [
		"/home/hank/code/trees/",
		"~/code/trees/",
		"$HOME/code/trees/",
	]);
	assert.deepEqual(
		extractWorktreePaths(
			{
				absolute: "/home/hank/code/trees/alpha/src/index.ts",
				tilde: "~/code/trees/beta",
				legacy: "/home/hank/repos/worktrees/gamma",
			},
			custom,
			HOME,
		),
		["/home/hank/code/trees/alpha", "/home/hank/code/trees/beta"],
	);

	// A root outside $HOME has no `~` spelling, so only the absolute form matches.
	const outside = "/srv/worktrees";
	assert.deepEqual(worktreeRootNeedles(outside, HOME), ["/srv/worktrees/"]);
	assert.deepEqual(
		extractWorktreePaths({ a: "/srv/worktrees/one/README.md", b: "~/repos/worktrees/two" }, outside, HOME),
		["/srv/worktrees/one"],
	);
});

test("Bash extraction ignores heredoc payloads but keeps executable command text", () => {
	const command = `node - <<'NODE'
const fixture = "/home/hank/repos/worktrees/mentioned-only";
NODE
cd /home/hank/repos/worktrees/actually-used && npm test`;

	assert.deepEqual(extractWorktreePathsFromToolCall("bash", { command }, WORKTREE_ROOT, HOME), [
		"/home/hank/repos/worktrees/actually-used",
	]);
	assert.deepEqual(
		extractWorktreePathsFromToolCall(
			"bash",
			{ command: "git worktree add /home/hank/repos/worktrees/new-worktree -b fix/new-worktree origin/main" },
			WORKTREE_ROOT,
			HOME,
		),
		["/home/hank/repos/worktrees/new-worktree"],
	);
});

test("entry reconstruction counts targeted tool calls but ignores prose, heredoc payloads, and tool results", () => {
	const path = "/home/hank/repos/worktrees/feature-statusline";
	const entries = [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: `${path} is mentioned in prose` },
					{
						type: "toolCall",
						name: "bash",
						arguments: { command: `node <<'EOF'\nconst value = "${path}";\nEOF` },
					},
					{ type: "toolCall", name: "read", arguments: { path: `${path}/README.md` } },
				],
			},
		},
		{
			type: "message",
			message: { role: "toolResult", content: [{ type: "text", text: "/home/hank/repos/worktrees/ignored" }] },
		},
	];

	assert.deepEqual(extractWorktreePathsFromEntries(entries, WORKTREE_ROOT, HOME), [path]);
});

test("/statusline clear forgets the current branch's worktrees until targeted again", async (t) => {
	const root = process.env.PI_EXT_HERMETIC_ROOT;
	assert.ok(root);
	const old = await fixtureWorktree("old", "fix/old", join(root, "outside"));
	const fresh = await fixtureWorktree("fresh", "fix/fresh", root);
	const mock = createMockPi();
	Object.assign(mock.rawPi, {
		async exec(command: string, args: string[]) {
			const result = { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
			if (command !== "git") return { ...result, code: 1 };
			if (args.includes("rev-parse")) {
				return { ...result, stdout: old.path + "\n" + old.gitDir };
			}
			return { ...result, stdout: gitStatusOutput(args.includes(fresh.path) ? "fix/fresh" : "fix/old") };
		},
	});
	const touch = (path: string) => ({
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path } }] },
	});
	const branch: unknown[] = [touch(old.path)];
	const ui = createMockContext({
		mode: "tui", cwd: old.path,
		sessionManager: { getBranch: () => branch, getSessionId: () => "session" },
	});
	statuslineExtension(mock.pi);
	const emit = (name: string, event = {}) => mock.events.get(name)![0](event, ui.ctx);
	t.after(() => { emit("session_shutdown"); });
	emit("session_start");
	const factory = ui.footer;
	assert.ok(typeof factory === "function");
	const footer = factory({ requestRender() {} }, {}, { onBranchChange() {}, getExtensionStatuses: () => new Map() });
	const row = () => (footer.render(160) as string[]).find((line) => line.includes("⑂")) ?? "";
	await eventually(() => row().includes("fix/old"));
	const command = mock.commands.get("statusline")!;
	assert.ok(command.getArgumentCompletions?.("cl"));
	assert.equal(command.getArgumentCompletions?.("clear"), null, "Enter submits the completed command");
	const clear = async () => {
		await command.handler("clear", ui.ctx);
		assert.equal(row(), "");
	};
	// The mock records appends separately; expose them in the active branch like Pi does.
	mock.rawPi.appendEntry = (customType, data) => {
		branch.push({ type: "custom", customType, data });
	};
	await clear();
	emit("tool_call", { toolName: "read", input: { path: fresh.path } });
	await eventually(() => row().includes("fix/fresh"));
	assert.ok(!row().includes("fix/old"));
	branch.push(touch(fresh.path));
	emit("session_tree");
	await eventually(() => row().includes("fix/fresh"));
	assert.ok(!row().includes("fix/old"));
	await clear();
	emit("tool_call", { toolName: "read", input: { path: join(old.path, "README.md") } });
	await eventually(() => row().includes("fix/old"));
	branch.push(touch(old.path));
	emit("session_tree");
	await eventually(() => row().includes("fix/old"));
	assert.ok(!row().includes("fix/fresh"));
	branch.length = 0;
	emit("session_tree");
	await eventually(() => row().includes("fix/old"));
});

test("a cleared out-of-root cwd matches only its own paths, live and in history", async (t) => {
	const fixture = await fixtureWorktree("app.v2");
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	const sibling = await fixtureWorktree("app.v2-next", "fix/neighbor", fixture.root);
	const cwd = join(fixture.path, "src");
	const makeTracker = () => {
		const tracker = new SessionWorktreeTracker({
			home: join(fixture.root, "home"),
			worktreeRoot: join(fixture.root, "configured-root"),
			cacheDir: join(fixture.root, "cache"),
			exec: async (command, args) => {
				const stdout = args.includes("rev-parse")
					? fixture.path + "\n" + fixture.gitDir
					: gitStatusOutput("feature/statusline");
				return { stdout, stderr: "", code: command === "git" ? 0 : 1, killed: false, truncated: false };
			},
		});
		t.after(() => tracker.dispose());
		return tracker;
	};
	const tracker = makeTracker();
	await tracker.seedFromEntries([], cwd, { cleared: true });
	await tracker.observeToolInput("read", { path: sibling.path });
	await tracker.observeToolInput("bash", { command: "ls " + sibling.path + " ~/repos/worktrees/appXv2" });
	await tracker.observeToolInput("bash", { command: "cat <<EOF\n" + fixture.path + "\nEOF" });
	assert.deepEqual(tracker.getWorktrees(), []);
	await tracker.observeToolInput("bash", { command: 'git -C "$HOME/repos/worktrees/app.v2" status' });
	assert.deepEqual(tracker.getWorktrees().map((w) => w.path), [fixture.path]);

	const replay = makeTracker();
	await replay.seedFromEntries([{
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "../README.md" } }] },
	}], cwd, { cleared: true });
	assert.deepEqual(replay.getWorktrees().map((w) => w.path), [fixture.path]);
});

test("parseGitStatus derives branch, dirty state, ahead/behind, head, and upstream", () => {
	assert.deepEqual(parseGitStatus(gitStatusOutput("feature/statusline", 3, true, { ahead: 2 })), {
		branch: "feature/statusline",
		dirty: true,
		ahead: 2,
		behind: 3,
		head: HEAD_OID,
		upstream: "origin/feature/statusline",
	});
	assert.deepEqual(
		parseGitStatus(
			"# branch.oid abcdef1234567890abcdef1234567890abcdef12\n# branch.head (detached)\n# branch.ab +0 -0\n",
		),
		{ branch: "abcdef12", dirty: false, ahead: 0, behind: 0, head: "abcdef1234567890abcdef1234567890abcdef12" },
	);
	assert.deepEqual(parseGitStatus("# branch.oid (initial)\n# branch.head main\n"), {
		branch: "main",
		dirty: false,
		ahead: 0,
		behind: 0,
	});
});

test("readWorktreeMetadata derives repository, branch, and common git dir from linked-worktree metadata", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));

	assert.deepEqual(await readWorktreeMetadata(fixture.path), {
		path: fixture.path,
		repo: "pi-extensions",
		branch: "feature/statusline",
		commonDir: join(fixture.root, "pi-extensions", ".git"),
	});
});

test("the PR query passes branch names as variables and parses check rollups", () => {
	const query = buildPullRequestQuery(2);
	assert.match(query, /\$b0:String!,\$b1:String!/);
	assert.match(query, /b1:pullRequests\(headRefName:\$b1,first:5,orderBy:\{field:CREATED_AT,direction:DESC\}\)/);

	const node = (number: number, rollup: string | null, url = `https://github.com/o/r/pull/${number}`) => ({
		number,
		state: "open",
		url,
		headRefOid: HEAD_OID,
		commits: { nodes: [{ commit: { statusCheckRollup: rollup ? { state: rollup } : null } }] },
	});
	const parsed = parsePullRequestResponse(
		JSON.stringify({
			data: {
				repository: {
					b0: { nodes: [node(1, "SUCCESS"), node(2, "ERROR"), node(3, "EXPECTED")] },
					b1: { nodes: [node(4, null, "https://evil\u001b]8;;x"), { number: "bad" }] },
				},
			},
		}),
		2,
	);
	assert.deepEqual(parsed, [
		[
			{ number: 1, state: "OPEN", url: "https://github.com/o/r/pull/1", headRefOid: HEAD_OID, checks: "success" },
			{ number: 2, state: "OPEN", url: "https://github.com/o/r/pull/2", headRefOid: HEAD_OID, checks: "failure" },
			{ number: 3, state: "OPEN", url: "https://github.com/o/r/pull/3", headRefOid: HEAD_OID, checks: "pending" },
		],
		[{ number: 4, state: "OPEN", headRefOid: HEAD_OID }],
	]);
	assert.equal(parsePullRequestResponse("not json", 1), undefined);
	assert.equal(parsePullRequestResponse(JSON.stringify({ data: { repository: null } }), 1), undefined);
	assert.equal(parsePullRequestResponse(JSON.stringify({ data: { repository: {} } }), 1), undefined);
});

test("selectPullRequest ignores a finished PR that only shares a reused branch name", () => {
	const merged = { number: 5, state: "MERGED", headRefOid: "old" };
	const open = { number: 9, state: "OPEN", headRefOid: "other" };
	const local = { branch: "fix/x", ahead: 0, head: HEAD_OID, upstream: "origin/main" };

	assert.equal(selectPullRequest([merged, open], local), open, "an open PR always wins");
	assert.equal(selectPullRequest([merged], local), undefined, "fresh work on a reused name stays visible");
	assert.equal(selectPullRequest([merged], { ...local, ahead: 3 }), undefined);
	assert.equal(selectPullRequest([{ ...merged, headRefOid: HEAD_OID }], local)?.number, 5, "same head is this PR");
	assert.equal(
		selectPullRequest([merged], { ...local, upstream: "origin/fix/x" })?.number,
		5,
		"everything pushed to the same-named branch belongs to the newest PR",
	);
	assert.equal(selectPullRequest([merged], { ...local, upstream: "origin/fix/x", ahead: 1 }), undefined);
	assert.equal(selectPullRequest([], local), undefined);
});

test("SessionWorktreeTracker looks up every worktree of a repository in one gh call", async (t) => {
	const first = await fixtureWorktree("alpha", "feat/alpha");
	t.after(() => rm(first.root, { recursive: true, force: true }));
	const second = await fixtureWorktree("beta", "feat/beta", first.root);
	const github = fakeGitHub(new Map([["feat/beta", [{ number: 12, state: "OPEN", rollup: "SUCCESS" }]]]));
	const ghArgs: string[][] = [];
	const tracker = new SessionWorktreeTracker({
		worktreeRoot: join(first.root, "home", "repos", "worktrees"),
		home: join(first.root, "home"),
		now: () => 1_000_000,
		exec: async (command, args, options) => {
			if (command === "git") {
				const branch = args[2] === first.path ? "feat/alpha" : "feat/beta";
				return { stdout: gitStatusOutput(branch, 0, false, { upstream: "origin/main" }), stderr: "", code: 0, killed: false, truncated: false };
			}
			ghArgs.push(args);
			assert.equal(options.cwd, first.path);
			return github.respond(args);
		},
	});

	await tracker.observeToolInput("bash", { command: `ls ${first.path} ${second.path}` });
	assert.deepEqual(github.calls, [["feat/alpha", "feat/beta"]]);
	assert.deepEqual(ghArgs[0]?.slice(0, 6), ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}"]);
	assert.deepEqual(
		tracker.getWorktrees().map((worktree) => [worktree.branch, worktree.pr, worktree.prChecks]),
		[
			["feat/alpha", undefined, undefined],
			["feat/beta", 12, "success"],
		],
	);
});

test("SessionWorktreeTracker polls on a cadence set by PR and CI state", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	let now = 1_000_000;
	const prs = new Map<string, FakeNode[]>();
	const github = fakeGitHub(prs);
	const tracker = new SessionWorktreeTracker({
		worktreeRoot: join(fixture.root, "home", "repos", "worktrees"),
		home: join(fixture.root, "home"),
		now: () => now,
		exec: async (command, args) =>
			command === "git"
				? { stdout: gitStatusOutput("feature/statusline"), stderr: "", code: 0, killed: false, truncated: false }
				: github.respond(args),
	});

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.equal(github.calls.length, 1);

	// Turn ends no longer call GitHub on every turn.
	now += PR_ABSENT_INTERVAL_MS - 1;
	await tracker.refresh();
	assert.equal(github.calls.length, 1, "a missing PR is not re-asked every turn");

	now += 1;
	prs.set("feature/statusline", [{ number: 10, state: "OPEN", rollup: "PENDING" }]);
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 2);
	assert.equal(tracker.getWorktrees()[0]?.prChecks, "pending");

	now += PR_PENDING_INTERVAL_MS;
	prs.set("feature/statusline", [{ number: 10, state: "OPEN", rollup: "FAILURE" }]);
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 3, "running checks are watched closely");
	assert.equal(tracker.getWorktrees()[0]?.prChecks, "failure");

	now += PR_PENDING_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 3, "settled checks fall back to the slow interval");

	now += PR_SETTLED_INTERVAL_MS;
	prs.set("feature/statusline", [{ number: 10, state: "MERGED" }]);
	await tracker.refresh();
	assert.equal(github.calls.length, 4);
	assert.deepEqual(tracker.getWorktrees(), [], "merged PR worktrees are no longer active work");

	now += PR_IDLE_INTERVAL_MS * 10;
	await tracker.refresh();
	assert.equal(github.calls.length, 4, "a merged PR is never polled again");

	await rm(join(fixture.path, ".git"));
	await tracker.refresh();
	assert.deepEqual(tracker.getWorktrees(), []);
	tracker.dispose();
});

test("SessionWorktreeTracker re-checks soon after a commit or push, and slows down while idle", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	let now = 1_000_000;
	let status = { ahead: 1, head: HEAD_OID, upstream: "origin/main" };
	const github = fakeGitHub(new Map());
	const tracker = new SessionWorktreeTracker({
		worktreeRoot: join(fixture.root, "home", "repos", "worktrees"),
		home: join(fixture.root, "home"),
		now: () => now,
		exec: async (command, args) =>
			command === "git"
				? { stdout: gitStatusOutput("feature/statusline", 0, false, status), stderr: "", code: 0, killed: false, truncated: false }
				: github.respond(args),
	});

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.equal(github.calls.length, 1);
	assert.equal(tracker.getWorktrees()[0]?.ahead, 1);

	// `git push -u`: the upstream switches and the remote-tracking ref appears.
	status = { ahead: 0, head: HEAD_OID, upstream: "origin/feature/statusline" };
	const pushed = join(fixture.root, "pi-extensions", ".git", "refs", "remotes", "origin", "feature");
	await mkdir(pushed, { recursive: true });
	await writeFile(join(pushed, "statusline"), `${HEAD_OID}\n`);
	now += PR_MIN_INTERVAL_MS - 1;
	await tracker.refresh();
	assert.equal(github.calls.length, 1, "local changes still respect the floor");
	now += 1;
	await tracker.refresh();
	assert.equal(github.calls.length, 2, "a push is when a PR is likely to appear");

	// The timer keeps polling between turns...
	now += PR_ABSENT_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 3, "an idle session still notices a new PR");
	// ...but once no turn has ended for a while, the absent interval stretches.
	now += PR_IDLE_AFTER_MS - PR_ABSENT_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 3);
	now += PR_IDLE_INTERVAL_MS - (PR_IDLE_AFTER_MS - PR_ABSENT_INTERVAL_MS);
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 4);
	tracker.dispose();
});

test("SessionWorktreeTracker keeps the last known PR through failed lookups", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	let now = 1_000_000;
	const github = fakeGitHub(new Map([["feature/statusline", [{ number: 7, state: "OPEN", rollup: "SUCCESS" }]]]));
	let changes = 0;
	const tracker = new SessionWorktreeTracker({
		worktreeRoot: join(fixture.root, "home", "repos", "worktrees"),
		home: join(fixture.root, "home"),
		now: () => now,
		onChange: () => changes++,
		exec: async (command, args) =>
			command === "git"
				? { stdout: gitStatusOutput("feature/statusline"), stderr: "", code: 0, killed: false, truncated: false }
				: github.respond(args),
	});

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.deepEqual(tracker.getWorktrees(), [
		{
			path: fixture.path,
			commonDir: join(fixture.root, "pi-extensions", ".git"),
			repo: "pi-extensions",
			branch: "feature/statusline",
			dirty: false,
			ahead: 0,
			behind: 0,
			pr: 7,
			prState: "OPEN",
			prUrl: "https://github.com/hank-warren/pi-extensions/pull/7",
			prChecks: "success",
		},
	]);
	assert.ok(changes >= 1);

	github.setFailing(true);
	now += PR_SETTLED_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 2);
	assert.equal(tracker.getWorktrees()[0]?.pr, 7);

	github.setFailing(false);
	now += PR_FAILURE_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 3, "a failure retries on the short interval");
	tracker.dispose();
});

test("classifyLookupFailure separates rate limits and non-GitHub repositories from transient errors", () => {
	assert.equal(classifyLookupFailure("GraphQL: API rate limit exceeded for user ID 1."), "rate-limited");
	assert.equal(classifyLookupFailure("HTTP 403: You have exceeded a secondary rate limit."), "rate-limited");
	assert.equal(classifyLookupFailure('error parsing "owner" value: no git remotes found'), "unsupported");
	assert.equal(
		classifyLookupFailure(
			'error parsing "owner" value: none of the git remotes configured for this repository point to a known GitHub host.',
		),
		"unsupported",
	);
	assert.equal(classifyLookupFailure("HTTP 502: Bad Gateway"), "failed");
	assert.equal(classifyLookupFailure(""), "failed");
});

test("sibling pi processes share one lookup per repository through the host cache", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	let now = 1_000_000;
	const github = fakeGitHub(new Map([["feature/statusline", [{ number: 7, state: "OPEN", rollup: "SUCCESS" }]]]));
	const first = session(fixture, github, { now: () => now });
	const second = session(fixture, github, { now: () => now });
	t.after(() => {
		first.dispose();
		second.dispose();
	});
	const touch = { path: join(fixture.path, "README.md") };

	await first.observeToolInput("read", touch);
	await second.observeToolInput("read", touch);
	assert.equal(github.calls.length, 1, "the second session adopts the first one's answer");
	assert.equal(second.getWorktrees()[0]?.pr, 7);

	now += PR_SETTLED_INTERVAL_MS;
	await first.pollPullRequests();
	now += PR_POLL_TICK_MS;
	await second.pollPullRequests();
	assert.equal(github.calls.length, 2, "one lookup per interval for the whole host");

	// Tree navigation and reloads rebuild the tracker; the rebuilt one starts from the cache.
	const rebuilt = session(fixture, github, { now: () => now });
	t.after(() => rebuilt.dispose());
	await rebuilt.observeToolInput("read", touch);
	assert.equal(github.calls.length, 2);
	assert.equal(rebuilt.getWorktrees()[0]?.pr, 7);
});

test("a sibling mid-lookup holds the repository and the others take its answer", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	let now = 1_000_000;
	const github = fakeGitHub(new Map([["feature/statusline", [{ number: 7, state: "OPEN", rollup: "SUCCESS" }]]]));
	let started = 0;
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const beforeGh = async () => {
		started++;
		await gate;
	};
	const first = session(fixture, github, { now: () => now, beforeGh });
	const second = session(fixture, github, { now: () => now, beforeGh });
	t.after(() => {
		release();
		first.dispose();
		second.dispose();
	});
	const touch = { path: join(fixture.path, "README.md") };

	const firstLookup = first.observeToolInput("read", touch);
	await eventually(() => started === 1);
	await second.observeToolInput("read", touch);
	assert.equal(started, 1, "only the lock holder asks GitHub");
	assert.equal(second.getWorktrees()[0]?.pr, undefined);

	release();
	await firstLookup;
	now += PR_POLL_TICK_MS;
	await second.pollPullRequests();
	assert.equal(started, 1);
	assert.equal(second.getWorktrees()[0]?.pr, 7, "the next tick adopts the holder's answer");
});

test("an unpushed branch is checked rarely, a local commit asks nothing, and a push asks soon", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	const start = 1_000_000;
	let now = start;
	let status: Status = { ahead: 0, head: HEAD_OID, upstream: "origin/main" };
	const github = fakeGitHub(new Map());
	const tracker = session(fixture, github, { now: () => now, status: () => status });
	t.after(() => tracker.dispose());

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.equal(github.calls.length, 1, "a new worktree is checked once, for a PR pushed from elsewhere");

	now += PR_ABSENT_INTERVAL_MS;
	await tracker.refresh();
	assert.equal(github.calls.length, 1, "no PR can exist for a branch on no remote");
	now = start + PR_UNPUBLISHED_INTERVAL_MS;
	await tracker.refresh();
	assert.equal(github.calls.length, 2);

	status = { ahead: 1, head: NEXT_OID, upstream: "origin/main" };
	now += PR_MIN_INTERVAL_MS;
	await tracker.refresh();
	assert.equal(github.calls.length, 2, "GitHub cannot see a local commit");

	// `git push` without -u: upstream unchanged, but the remote-tracking ref appears.
	const remoteRef = join(fixture.root, "pi-extensions", ".git", "refs", "remotes", "origin", "feature");
	await mkdir(remoteRef, { recursive: true });
	await writeFile(join(remoteRef, "statusline"), `${NEXT_OID}\n`);
	await tracker.refresh();
	assert.equal(github.calls.length, 3, "a push is when a PR appears");

	now += PR_ABSENT_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 4, "a published branch is watched for its PR");
});

test("CI finishing in the usual 5-10 minutes shows up within one fast interval, with no turn needed", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	const prs = new Map([["feature/statusline", [{ number: 3, state: "OPEN", rollup: "PENDING" } as FakeNode]]]);
	const github = fakeGitHub(prs);
	for (const finishesAfter of [5 * 60_000 + 1_000, 7 * 60_000 + 3_000, 10 * 60_000 - 2_000, 14 * 60_000]) {
		const start = 1_000_000;
		let now = start;
		prs.set("feature/statusline", [{ number: 3, state: "OPEN", rollup: "PENDING" }]);
		const tracker = session(fixture, github, { now: () => now, cacheDir: join(fixture.root, `cache-${finishesAfter}`) });
		await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
		let shownAt: number | undefined;
		while (shownAt === undefined && now < start + 20 * 60_000) {
			now += PR_POLL_TICK_MS;
			if (now - start >= finishesAfter) prs.set("feature/statusline", [{ number: 3, state: "OPEN", rollup: "SUCCESS" }]);
			await tracker.pollPullRequests();
			if (tracker.getWorktrees()[0]?.prChecks === "success") shownAt = now;
		}
		tracker.dispose();
		assert.ok(shownAt !== undefined, `never showed CI finishing at ${finishesAfter / 1000} s`);
		assert.ok(
			shownAt - start - finishesAfter <= PR_PENDING_INTERVAL_MS,
			`CI finishing at ${finishesAfter / 1000} s showed ${(shownAt - start - finishesAfter) / 1000} s late`,
		);
	}
});

test("long-running checks back off, and a session nobody uses stops polling", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	const start = 1_000_000;
	let now = start;
	const times: number[] = [];
	const github = fakeGitHub(new Map([["feature/statusline", [{ number: 3, state: "OPEN", rollup: "EXPECTED" }]]]));
	const tracker = session(fixture, github, {
		now: () => now,
		beforeGh: async () => {
			times.push(now);
		},
	});
	t.after(() => tracker.dispose());

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.equal(tracker.getWorktrees()[0]?.prChecks, "pending");
	while (now < start + 3 * 60 * 60_000) {
		now += PR_POLL_TICK_MS;
		await tracker.pollPullRequests();
	}

	const gaps = times.slice(1).map((time, index) => [time - start, time - (times[index] as number)] as const);
	for (const [at, gap] of gaps) {
		const expected =
			at <= PR_PENDING_FAST_FOR_MS
				? PR_PENDING_INTERVAL_MS
				: at <= PR_PENDING_SLOW_FOR_MS + PR_PENDING_SLOW_INTERVAL_MS
					? PR_PENDING_SLOW_INTERVAL_MS
					: PR_PENDING_MAX_INTERVAL_MS;
		assert.equal(gap, expected, `lookup ${at / 1000} s after checks started`);
	}
	assert.equal(gaps.at(-1)?.[1], PR_PENDING_MAX_INTERVAL_MS, "a check that never reports is capped, not pinned");
	assert.ok((times.at(-1) as number) - start < PR_DORMANT_AFTER_MS, "an hour without a turn stops polling");
	assert.ok(times.length <= 70, `expected at most 70 lookups in three hours, saw ${times.length}`);

	const before = times.length;
	await tracker.refresh();
	assert.equal(times.length, before + 1, "the next turn resumes");
});

test("a rate limit pauses every repository in every session on the host", async (t) => {
	const limited = await fixtureWorktree();
	const healthy = await fixtureWorktree();
	t.after(() => rm(limited.root, { recursive: true, force: true }));
	t.after(() => rm(healthy.root, { recursive: true, force: true }));
	let now = 1_000_000;
	const cacheDir = join(limited.root, "cache");
	const limitedGitHub = fakeGitHub(new Map());
	limitedGitHub.setFailing("GraphQL: API rate limit exceeded for user ID 1.");
	const healthyGitHub = fakeGitHub(new Map());
	const first = session(limited, limitedGitHub, { now: () => now, cacheDir });
	const second = session(healthy, healthyGitHub, { now: () => now, cacheDir });
	t.after(() => {
		first.dispose();
		second.dispose();
	});

	await first.observeToolInput("read", { path: join(limited.path, "README.md") });
	assert.equal(limitedGitHub.calls.length, 1);
	await second.observeToolInput("read", { path: join(healthy.path, "README.md") });
	assert.equal(healthyGitHub.calls.length, 0, "the limit is the account's, not the repository's");

	now += PR_RATE_LIMIT_BACKOFF_MS - 1;
	await second.refresh();
	await first.refresh();
	assert.equal(healthyGitHub.calls.length + limitedGitHub.calls.length, 1);
	now += 1;
	await second.refresh();
	assert.equal(healthyGitHub.calls.length, 1);
});

test("repeated failures back off exponentially, and a repository outside GitHub rests for hours", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	let now = 1_000_000;
	const github = fakeGitHub(new Map());
	github.setFailing(true);
	const tracker = session(fixture, github, { now: () => now });
	t.after(() => tracker.dispose());

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.equal(github.calls.length, 1);
	now += PR_FAILURE_INTERVAL_MS - 1;
	await tracker.refresh();
	assert.equal(github.calls.length, 1);
	now += 1;
	await tracker.refresh();
	assert.equal(github.calls.length, 2);
	now += PR_FAILURE_INTERVAL_MS;
	await tracker.refresh();
	assert.equal(github.calls.length, 2, "the second failure waits twice as long");
	now += PR_FAILURE_INTERVAL_MS;
	await tracker.refresh();
	assert.equal(github.calls.length, 3);

	github.setFailing('error parsing "owner" value: no git remotes found');
	now += PR_FAILURE_INTERVAL_MS * 4;
	await tracker.refresh();
	assert.equal(github.calls.length, 4);
	now += PR_UNSUPPORTED_RETRY_MS - 1;
	await tracker.refresh();
	assert.equal(github.calls.length, 4, "no GitHub remote is not a blip");
	now += 1;
	await tracker.refresh();
	assert.equal(github.calls.length, 5);
});

test("isPullRequestAction spots commands that change a PR or start its CI", () => {
	const bash = (command: string) => isPullRequestAction("bash", { command });
	for (const command of [
		"gh run rerun 40742717132 -R hank-warren/pi-extensions",
		"gh run rerun --failed 123",
		"gh run cancel 123",
		"gh workflow run ci.yml --ref feat/x",
		"cd ~/repos/worktrees/x && gh pr create --fill",
		"gh pr merge 76 --squash",
		"gh pr ready 76",
		"gh pr close 76 && echo done",
		"gh pr reopen 76",
		"gh stack submit --auto",
		"gh stack push",
		"gh stack sync --prune",
		"gh stack merge --yes",
		"gh stack link branch-a branch-b",
		"git push -u origin HEAD",
		"git -C ~/repos/worktrees/x push",
		"git -c push.default=current push",
	]) {
		assert.equal(bash(command), true, command);
	}
	for (const command of [
		"gh pr view 76 --json state",
		"gh pr checks 76 --watch",
		"gh run watch 123",
		"gh run view 123 --log",
		"git stash push -m wip",
		"git log --oneline",
		"cat <<'EOF'\ngh pr merge 76\nEOF",
	]) {
		assert.equal(bash(command), false, command);
	}
	assert.equal(isPullRequestAction("functions.bash", { command: "gh pr merge 1" }), true);
	assert.equal(isPullRequestAction("write", { path: "README.md", content: "gh pr merge 1" }), false);
	assert.equal(isPullRequestAction("bash", { command: 7 }), false);
});

test("a rerun or merge from this session is looked at within seconds, not at the next settled poll", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	const start = 1_000_000;
	let now = start;
	const prs = new Map([["feature/statusline", [{ number: 76, state: "OPEN", rollup: "SUCCESS" } as FakeNode]]]);
	const github = fakeGitHub(prs);
	const tracker = session(fixture, github, { now: () => now });
	t.after(() => tracker.dispose());
	const tick = async (until: number) => {
		while (now < until) {
			now += PR_POLL_TICK_MS;
			await tracker.pollPullRequests();
		}
	};

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.equal(tracker.getWorktrees()[0]?.prChecks, "success");

	await tick(start + 60_000);
	tracker.observeToolResult("bash", { command: "gh pr view 76" });
	await tick(start + 120_000);
	assert.equal(github.calls.length, 1, "reading a PR changes nothing");

	// Two actions in quick succession cost one lookup, after the last of them.
	tracker.observeToolResult("bash", { command: "gh run rerun 123" });
	await tick(now + PR_POLL_TICK_MS);
	tracker.observeToolResult("bash", { command: "gh run rerun 456" });
	const nudged = now;
	prs.set("feature/statusline", [{ number: 76, state: "OPEN", rollup: "PENDING" }]);
	await tick(nudged + PR_NUDGE_DELAY_MS - PR_POLL_TICK_MS);
	assert.equal(github.calls.length, 1, "GitHub gets a moment to register the rerun");
	await tick(nudged + PR_NUDGE_DELAY_MS);
	assert.equal(github.calls.length, 2);
	assert.equal(tracker.getWorktrees()[0]?.prChecks, "pending", "the rerun shows up long before the 5 min poll");

	prs.set("feature/statusline", [{ number: 76, state: "OPEN", rollup: "SUCCESS" }]);
	await tick(now + PR_PENDING_INTERVAL_MS);
	assert.equal(tracker.getWorktrees()[0]?.prChecks, "success");

	tracker.observeToolResult("bash", { command: "gh pr merge 76 --squash" });
	prs.set("feature/statusline", [{ number: 76, state: "MERGED" }]);
	await tick(now + PR_NUDGE_DELAY_MS);
	assert.deepEqual(tracker.getWorktrees(), [], "a merged worktree leaves the line within seconds");
	const calls = github.calls.length;
	await tick(now + PR_SETTLED_INTERVAL_MS * 2);
	assert.equal(github.calls.length, calls, "an answered nudge is not repeated");
});

test("sessions on different branches of one repository share one lookup per interval", async (t) => {
	const alpha = await fixtureWorktree("alpha", "feat/alpha");
	t.after(() => rm(alpha.root, { recursive: true, force: true }));
	const beta = await fixtureWorktree("beta", "feat/beta", alpha.root);
	const remotes = join(alpha.root, "pi-extensions", ".git", "refs", "remotes", "origin", "feat");
	await mkdir(remotes, { recursive: true });
	await writeFile(join(remotes, "alpha"), `${HEAD_OID}\n`);
	await writeFile(join(remotes, "beta"), `${HEAD_OID}\n`);
	const start = 1_000_000;
	let now = start;
	const github = fakeGitHub(new Map([["feat/beta", [{ number: 2, state: "OPEN", rollup: "SUCCESS" }]]]));
	const asked: string[] = [];
	const tracker = (name: string) =>
		new SessionWorktreeTracker({
			worktreeRoot: join(alpha.root, "home", "repos", "worktrees"),
			home: join(alpha.root, "home"),
			cacheDir: join(alpha.root, "cache"),
			now: () => now,
			exec: async (command, args) => {
				if (command === "git") {
					const branch = args[2] === alpha.path ? "feat/alpha" : "feat/beta";
					return { stdout: gitStatusOutput(branch), stderr: "", code: 0, killed: false, truncated: false };
				}
				asked.push(name);
				return github.respond(args);
			},
		});
	const first = tracker("first");
	const second = tracker("second");
	t.after(() => {
		first.dispose();
		second.dispose();
	});

	await first.observeToolInput("read", { path: join(alpha.path, "README.md") });
	now += PR_POLL_TICK_MS;
	await second.observeToolInput("read", { path: join(beta.path, "README.md") });
	assert.deepEqual(github.calls, [["feat/alpha"], ["feat/beta", "feat/alpha"]], "the other session's branch rides along");

	while (now < start + 30 * 60_000) {
		now += PR_POLL_TICK_MS;
		await first.pollPullRequests();
		await second.pollPullRequests();
	}
	assert.ok(github.calls.length <= 32, `one lookup per minute for the repository, saw ${github.calls.length} in 30 min`);
	assert.ok(
		github.calls.slice(1).every((branches) => branches.includes("feat/alpha") && branches.includes("feat/beta")),
		"every lookup refreshes both sessions' branches",
	);
	assert.equal(asked.filter((name) => name === "second").length, 1, "the settled session never has to ask again");
	assert.equal(second.getWorktrees()[0]?.pr, 2);
	assert.equal(first.getWorktrees()[0]?.pr, undefined);
});

test("a local commit on a reused branch name re-selects from the held answer without a lookup", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	let now = 1_000_000;
	let status: Status = { ahead: 0, head: HEAD_OID, upstream: "origin/main" };
	const github = fakeGitHub(new Map([["feature/statusline", [{ number: 5, state: "MERGED", headRefOid: HEAD_OID }]]]));
	const tracker = session(fixture, github, { now: () => now, status: () => status });
	t.after(() => tracker.dispose());

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.deepEqual(tracker.getWorktrees(), [], "the merged PR holds exactly this commit");

	status = { ahead: 1, head: NEXT_OID, upstream: "origin/main" };
	now += PR_MIN_INTERVAL_MS;
	await tracker.refresh();
	assert.equal(github.calls.length, 1, "nothing new to ask GitHub");
	assert.equal(tracker.getWorktrees()[0]?.branch, "feature/statusline", "new work on the old name is visible again");
	assert.equal(tracker.getWorktrees()[0]?.pr, undefined);
});

/** An event source the test drives: which PRs are live, and when they report a change. */
function fakeEventSource() {
	const state = {
		watched: [] as string[],
		live: new Set<string>(),
		disposed: false,
		emit: (_url: string, _kind: "connected" | "event") => {},
	};
	const factory = (options: { onEvent: (url: string, kind: "connected" | "event") => void }) => {
		state.emit = options.onEvent;
		return {
			watch: (urls: readonly string[]) => {
				state.watched = [...urls];
			},
			isLive: (url: string) => state.live.has(url),
			dispose: () => {
				state.disposed = true;
			},
		};
	};
	return { state, factory };
}

test("a streamed PR is looked up on its events and otherwise polled only as a safety net", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	let now = 1_000_000;
	const prs = new Map<string, FakeNode[]>([["feature/statusline", [{ number: 10, state: "OPEN", rollup: "SUCCESS" }]]]);
	const github = fakeGitHub(prs);
	const events = fakeEventSource();
	const url = "https://github.com/hank-warren/pi-extensions/pull/10";
	const tracker = new SessionWorktreeTracker({
		worktreeRoot: join(fixture.root, "home", "repos", "worktrees"),
		home: join(fixture.root, "home"),
		cacheDir: join(fixture.root, "cache"),
		now: () => now,
		eventStreams: events.factory,
		exec: async (command, args) =>
			command === "git"
				? { stdout: gitStatusOutput("feature/statusline"), stderr: "", code: 0, killed: false, truncated: false }
				: github.respond(args),
	});
	t.after(() => tracker.dispose());

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.equal(github.calls.length, 1);
	assert.deepEqual(events.state.watched, [url], "the open PR is handed to the event source");

	// Without a live stream the settled cadence is unchanged.
	now += PR_SETTLED_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 2);

	events.state.live.add(url);
	now += PR_SETTLED_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 2, "a live stream replaces the settled poll");

	// A push lands: the event is acted on once it has settled.
	prs.set("feature/statusline", [{ number: 10, state: "OPEN", rollup: "PENDING", headRefOid: NEXT_OID }]);
	events.state.emit(url, "event");
	events.state.emit(url, "event");
	now += PR_EVENT_SETTLE_MS - 1;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 2);
	now += 1;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 3, "a burst of events costs one lookup");
	assert.equal(tracker.getWorktrees()[0]?.prChecks, "pending");

	// Running checks are polled only for commit statuses, which send no events.
	now += PR_PENDING_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 3);
	now += PR_STREAMED_PENDING_INTERVAL_MS - PR_PENDING_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 4);

	// The stream drops: the fast pending poll takes over at once.
	events.state.live.delete(url);
	now += PR_PENDING_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 5);

	// It reconnects and catches up; then the PR merges and stops being streamed.
	events.state.live.add(url);
	events.state.emit(url, "connected");
	now += PR_EVENT_SETTLE_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 6, "a reconnect catches up on anything missed");
	prs.set("feature/statusline", [{ number: 10, state: "MERGED", headRefOid: NEXT_OID }]);
	events.state.emit(url, "event");
	now += PR_EVENT_SETTLE_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 7);
	assert.deepEqual(tracker.getWorktrees(), []);
	assert.deepEqual(events.state.watched, [], "a merged PR's stream is closed");

	now += PR_STREAMED_SETTLED_INTERVAL_MS;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, 7);
	tracker.dispose();
	assert.ok(events.state.disposed);
});

test("streams close while a session is dormant and reopen with its next tool call", async (t) => {
	const fixture = await fixtureWorktree();
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	let now = 1_000_000;
	const github = fakeGitHub(new Map([["feature/statusline", [{ number: 10, state: "OPEN", rollup: "SUCCESS" }]]]));
	const events = fakeEventSource();
	const tracker = new SessionWorktreeTracker({
		worktreeRoot: join(fixture.root, "home", "repos", "worktrees"),
		home: join(fixture.root, "home"),
		cacheDir: join(fixture.root, "cache"),
		now: () => now,
		eventStreams: events.factory,
		exec: async (command, args) =>
			command === "git"
				? { stdout: gitStatusOutput("feature/statusline"), stderr: "", code: 0, killed: false, truncated: false }
				: github.respond(args),
	});
	t.after(() => tracker.dispose());

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.equal(events.state.watched.length, 1);
	now += PR_DORMANT_AFTER_MS;
	await tracker.pollPullRequests();
	assert.deepEqual(events.state.watched, []);
	// An event racing the close changes nothing while dormant.
	events.state.emit("https://github.com/hank-warren/pi-extensions/pull/10", "event");
	now += PR_EVENT_SETTLE_MS;
	const calls = github.calls.length;
	await tracker.pollPullRequests();
	assert.equal(github.calls.length, calls);

	await tracker.refresh();
	assert.equal(events.state.watched.length, 1);
});

test("readGhStackState parses schema v1 stack files and builds GitHub stack URLs", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-statusline-gh-stack-"));
	t.after(() => rm(dir, { recursive: true, force: true }));

	assert.deepEqual(await readGhStackState(dir), []);

	await writeFile(
		join(dir, "gh-stack"),
		JSON.stringify({
			schemaVersion: 1,
			repository: "github.com:fezcodev/freeuse",
			stacks: [
				{
					number: 7,
					trunk: { branch: "main", head: "aaa" },
					branches: [
						{ branch: "auth", pullRequest: { number: 10, url: "https://github.com/fezcodev/freeuse/pull/10", merged: true } },
						{ branch: "api", pullRequest: { number: 11, url: "https://github.com/fezcodev/freeuse/pull/11" } },
						{ branch: "ui" },
					],
				},
				{
					trunk: { branch: "main" },
					branches: [{ branch: "local-a" }, { branch: "local-b" }],
				},
			],
		}),
	);

	const stacks = await readGhStackState(dir);
	assert.equal(stacks.length, 2);
	assert.deepEqual(stacks[0], {
		key: "#7",
		number: 7,
		url: "https://github.com/fezcodev/freeuse/stack/7",
		trunk: "main",
		branches: [
			{ branch: "auth", prNumber: 10, prUrl: "https://github.com/fezcodev/freeuse/pull/10", merged: true },
			{ branch: "api", prNumber: 11, prUrl: "https://github.com/fezcodev/freeuse/pull/11" },
			{ branch: "ui" },
		],
	});
	assert.equal(stacks[1]?.number, undefined);
	assert.equal(stacks[1]?.url, undefined);
	assert.equal(stacks[1]?.key, "local:main:local-a/local-b");
});

test("SessionWorktreeTracker tracks gh-stack layers in one GraphQL batch, rolls up CI, and hides when all layers merge", async (t) => {
	const fixture = await fixtureWorktree("stack-wt", "api");
	t.after(() => rm(fixture.root, { recursive: true, force: true }));
	const commonDir = join(fixture.root, "pi-extensions", ".git");
	await writeFile(
		join(commonDir, "gh-stack"),
		JSON.stringify({
			schemaVersion: 1,
			repository: "github.com:hank-warren/pi-extensions",
			stacks: [
				{
					number: 7,
					trunk: { branch: "main" },
					branches: [
						{ branch: "auth", pullRequest: { number: 10, url: "https://github.com/hank-warren/pi-extensions/pull/10" } },
						{ branch: "api", pullRequest: { number: 11, url: "https://github.com/hank-warren/pi-extensions/pull/11" } },
						{ branch: "ui", pullRequest: { number: 12, url: "https://github.com/hank-warren/pi-extensions/pull/12" } },
					],
				},
			],
		}),
	);

	let now = 1_000_000;
	const prs = new Map<string, FakeNode[]>([
		["auth", [{ number: 10, state: "MERGED" }]],
		["api", [{ number: 11, state: "OPEN", rollup: "SUCCESS" }]],
		["ui", [{ number: 12, state: "OPEN", rollup: "FAILURE" }]],
	]);
	const github = fakeGitHub(prs);
	const events = fakeEventSource();
	const tracker = new SessionWorktreeTracker({
		worktreeRoot: join(fixture.root, "home", "repos", "worktrees"),
		home: join(fixture.root, "home"),
		cacheDir: join(fixture.root, "cache"),
		now: () => now,
		eventStreams: events.factory,
		exec: async (command, args) =>
			command === "git"
				? { stdout: gitStatusOutput("api"), stderr: "", code: 0, killed: false, truncated: false }
				: github.respond(args),
	});
	t.after(() => tracker.dispose());

	await tracker.observeToolInput("read", { path: join(fixture.path, "README.md") });
	assert.deepEqual(github.calls, [["api", "auth", "ui"]], "all layers of the stack ride in one query");
	assert.deepEqual(tracker.getWorktrees()[0]?.stack, {
		key: "#7",
		number: 7,
		url: "https://github.com/hank-warren/pi-extensions/stack/7",
		activeCount: 2,
		totalCount: 3,
		position: 2,
		checks: "failure",
	});
	assert.deepEqual(events.state.watched, [
		"https://github.com/hank-warren/pi-extensions/pull/11",
		"https://github.com/hank-warren/pi-extensions/pull/12",
	]);

	// Even when the checked-out layer merges, the stack stays visible while another layer is open.
	prs.set("api", [{ number: 11, state: "MERGED" }]);
	prs.set("ui", [{ number: 12, state: "OPEN", rollup: "SUCCESS" }]);
	events.state.emit("https://github.com/hank-warren/pi-extensions/pull/12", "event");
	now += PR_EVENT_SETTLE_MS;
	await tracker.pollPullRequests();
	assert.equal(tracker.getWorktrees()[0]?.stack?.activeCount, 1);
	assert.equal(tracker.getWorktrees()[0]?.stack?.checks, "success");

	// Once every layer is merged, the stack leaves the statusline.
	prs.set("ui", [{ number: 12, state: "MERGED" }]);
	events.state.emit("https://github.com/hank-warren/pi-extensions/pull/12", "event");
	now += PR_EVENT_SETTLE_MS;
	await tracker.pollPullRequests();
	assert.deepEqual(tracker.getWorktrees(), []);
});

test("SessionWorktreeTracker tracks a main checkout while on a gh-stack branch and drops it off-stack", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-statusline-main-stack-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const repoPath = join(root, "freeuse");
	const gitDir = join(repoPath, ".git");
	await mkdir(gitDir, { recursive: true });
	await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/layer2\n");
	await writeFile(
		join(gitDir, "gh-stack"),
		JSON.stringify({
			schemaVersion: 1,
			repository: "github.com:fezcodev/freeuse",
			stacks: [{ number: 3, trunk: { branch: "main" }, branches: [{ branch: "layer1" }, { branch: "layer2" }] }],
		}),
	);

	let currentBranch = "layer2";
	const github = fakeGitHub(new Map([["layer1", [{ number: 5, state: "OPEN", rollup: "PENDING" }]]]));
	const tracker = new SessionWorktreeTracker({
		worktreeRoot: join(root, "worktrees"),
		home: root,
		cacheDir: join(root, "cache"),
		now: () => 1_000_000,
		exec: async (command, args) => {
			if (command === "git" && args.includes("rev-parse")) {
				return { stdout: `${repoPath}\n${gitDir}\n`, stderr: "", code: 0, killed: false, truncated: false };
			}
			if (command === "git") {
				return { stdout: gitStatusOutput(currentBranch), stderr: "", code: 0, killed: false, truncated: false };
			}
			return github.respond(args);
		},
	});
	t.after(() => tracker.dispose());

	await tracker.seedFromEntries([], repoPath);
	assert.equal(tracker.getWorktrees().length, 1);
	assert.equal(tracker.getWorktrees()[0]?.stack?.number, 3);
	assert.equal(tracker.getWorktrees()[0]?.stack?.checks, "pending");

	// Switching back to trunk removes the main checkout from the worktree row.
	currentBranch = "main";
	await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
	await tracker.refresh();
	assert.deepEqual(tracker.getWorktrees(), []);
});

test("SessionWorktreeTracker orders tracked worktrees by most recent touch", async (t) => {
	const first = await fixtureWorktree("alpha", "feat/alpha");
	t.after(() => rm(first.root, { recursive: true, force: true }));
	const second = await fixtureWorktree("beta", "feat/beta", first.root);
	const github = fakeGitHub(new Map());
	let changes = 0;
	const tracker = new SessionWorktreeTracker({
		worktreeRoot: join(first.root, "home", "repos", "worktrees"),
		home: join(first.root, "home"),
		cacheDir: join(first.root, "cache"),
		now: () => 1_000_000,
		onChange: () => changes++,
		exec: async (command, args) =>
			command === "git"
				? {
						stdout: gitStatusOutput(args[2] === first.path ? "feat/alpha" : "feat/beta"),
						stderr: "",
						code: 0,
						killed: false,
						truncated: false,
					}
				: github.respond(args),
	});
	t.after(() => tracker.dispose());

	await tracker.observeToolInput("read", { path: join(first.path, "a.ts") });
	await tracker.observeToolInput("read", { path: join(second.path, "b.ts") });
	assert.deepEqual(tracker.getWorktrees().map((w) => w.branch), ["feat/beta", "feat/alpha"]);

	const before = changes;
	await tracker.observeToolInput("read", { path: join(first.path, "a.ts") });
	assert.deepEqual(tracker.getWorktrees().map((w) => w.branch), ["feat/alpha", "feat/beta"]);
	assert.ok(changes > before, "touching an older worktree notifies the footer");
});
