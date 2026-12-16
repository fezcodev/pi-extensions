import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatTokenCount, renderStatusline, resolveServiceTierStatus, type StatuslineData } from "../index.ts";
import { type BooleanSettingKey, defaultSettings } from "../settings.ts";
import { STATUSLINE_THEMES, THEME_NAMES } from "../themes.ts";

const stripAnsi = (value: string): string => value.replace(/\x1b\[[0-9;]*m/g, "");

test("formatTokenCount formats compact decimal token counts", () => {
	assert.equal(formatTokenCount(999), "999");
	assert.equal(formatTokenCount(1_000), "1k");
	assert.equal(formatTokenCount(1_500), "1.5k");
	assert.equal(formatTokenCount(40_000), "40k");
	assert.equal(formatTokenCount(1_000_000), "1.0m");
	assert.equal(formatTokenCount(1_250_000), "1.3m");
});

test("renderStatusline renders the requested two-line layout in the Claude HUD palette", () => {
	const lines = renderStatusline(
		{
			model: "gpt-5.6-sol",
			cwd: "pi-extensions",
			cwdGit: { branch: "main", dirty: false, ahead: 0, behind: 0 },
			contextTokens: 40_000,
			contextWindow: 1_000_000,
			worktrees: [],
			sessionId: "019fafa7-29c0-7e99-9f82-5794d5721848",
		},
		120,
	);

	assert.deepEqual(lines.map(stripAnsi), [
		"gpt-5.6-sol | pi-extensions:main | 40k/1.0m",
		"019fafa7-29c0-7e99-9f82-5794d5721848",
	]);
	assert.equal(
		lines[0],
		"\x1b[38;2;0;153;255mgpt-5.6-sol\x1b[0m\x1b[2m | \x1b[0m" +
			"\x1b[38;2;220;220;220mpi-extensions\x1b[0m\x1b[2m:\x1b[0m" +
			"\x1b[38;2;86;182;194mmain\x1b[0m\x1b[2m | \x1b[0m" +
			"\x1b[38;2;0;175;80m40k\x1b[0m\x1b[2m/\x1b[0m\x1b[38;2;220;220;220m1.0m\x1b[0m",
	);
	assert.equal(lines[1], "\x1b[2m019fafa7-29c0-7e99-9f82-5794d5721848\x1b[0m");
});

test("renderStatusline appends the neon cache module and animates only its badge", () => {
	const data = {
		model: "gpt-5.6-sol",
		cwd: "pi-extensions",
		cwdGit: { branch: "main", dirty: false, ahead: 0, behind: 0 },
		contextTokens: 40_000,
		contextWindow: 1_000_000,
		worktrees: [
			{
				path: "/worktree",
				repo: "pi-extensions",
				branch: "feat/cache-wave",
				dirty: false,
				ahead: 0,
				behind: 0,
				pr: 45,
				prState: "OPEN" as const,
			},
		],
		sessionId: "session-id",
	};
	const normal = renderStatusline(data, 160);
	const frame0 = renderStatusline({ ...data, cacheCelebration: { percent: 96, frame: 0 } }, 160);
	const frame1 = renderStatusline({ ...data, cacheCelebration: { percent: 96, frame: 1 } }, 160);
	const frame2 = renderStatusline({ ...data, cacheCelebration: { percent: 96, frame: 2 } }, 160);
	const separator = "\x1b[2m | \x1b[0m";
	const animatedPrefixLength = normal[0].length + separator.length;

	assert.equal(
		stripAnsi(frame0[0]),
		"gpt-5.6-sol | pi-extensions:main | 40k/1.0m | ⚡96%·CACHE·HIT",
	);
	assert.equal(frame0[0].slice(0, normal[0].length), normal[0]);
	assert.equal(frame0[0].slice(normal[0].length, animatedPrefixLength), separator);
	assert.equal(frame0[0].slice(0, animatedPrefixLength), frame1[0].slice(0, animatedPrefixLength));
	// Whole badge flashes as one color: magenta on even frames, cyan on odd.
	assert.equal(
		frame0[0].slice(animatedPrefixLength),
		"\x1b[1m\x1b[38;2;255;0;255m⚡96%·CACHE·HIT\x1b[0m",
	);
	assert.equal(
		frame1[0].slice(animatedPrefixLength),
		"\x1b[1m\x1b[38;2;0;255;255m⚡96%·CACHE·HIT\x1b[0m",
	);
	assert.notEqual(frame0[0], frame1[0]);
	assert.equal(frame0[0], frame2[0]);
	assert.deepEqual(frame0.slice(1), normal.slice(1));
	assert.deepEqual(frame1.slice(1), normal.slice(1));
});

test("cache celebration rendering remains ANSI-width safe at narrow widths", () => {
	for (const width of [0, 1, 8, 12, 20, 40]) {
		const lines = renderStatusline(
			{
				model: "model",
				cwd: "repo",
				cwdGit: { branch: "main", dirty: false, ahead: 0, behind: 0 },
				contextTokens: 1_000,
				contextWindow: 10_000,
				worktrees: [],
				sessionId: "session",
				cacheCelebration: { percent: 96, frame: 7 },
			},
			width,
		);
		assert.equal(lines.length, 2);
		for (const line of lines) assert.ok(visibleWidth(line) <= width);
	}

	const firstLine = renderStatusline(
		{
			model: "model",
			cwd: "repo",
			cwdGit: null,
			contextTokens: 1_000,
			contextWindow: 10_000,
			worktrees: [],
			sessionId: "session",
			cacheCelebration: { percent: 96, frame: 0 },
		},
		80,
	)[0];
	assert.ok(stripAnsi(firstLine).endsWith("1k/10k | ⚡96%·CACHE·HIT"));
});

test("renderStatusline uses Claude HUD context warning thresholds", () => {
	const colors = [
		[499_999, "\x1b[38;2;0;175;80m"],
		[500_000, "\x1b[38;2;255;176;85m"],
		[700_000, "\x1b[38;2;230;200;0m"],
		[900_000, "\x1b[38;2;255;85;85m"],
	] as const;

	for (const [contextTokens, color] of colors) {
		const line = renderStatusline(
			{
				model: "model",
				cwd: "repo",
				cwdGit: { branch: "main", dirty: false, ahead: 0, behind: 0 },
				contextTokens,
				contextWindow: 1_000_000,
				worktrees: [],
				sessionId: "session",
			},
			80,
		)[0];
		assert.ok(line.includes(`${color}${formatTokenCount(contextTokens)}\x1b[0m`));
	}
});

test("renderStatusline inserts touched worktrees and pull requests before the session", () => {
	const lines = renderStatusline(
		{
			model: "gpt-5.6-sol",
			cwd: "pi-extensions",
			cwdGit: { branch: "main", dirty: true, ahead: 0, behind: 1 },
			contextTokens: 40_000,
			contextWindow: 1_000_000,
			worktrees: [
				{
					path: "/home/hank/repos/worktrees/feature-statusline",
					repo: "pi-extensions",
					branch: "feature/statusline",
					dirty: true,
					ahead: 0,
					behind: 2,
					pr: 7,
					prState: "OPEN",
				},
				{
					path: "/home/hank/repos/worktrees/fix-alerts",
					repo: "infrastructure",
					branch: "fix/alerts",
					dirty: false,
					ahead: 0,
					behind: 0,
					pr: 168,
					prState: "OPEN",
				},
			],
			sessionId: "019fafa7-29c0-7e99-9f82-5794d5721848",
		},
		160,
	);

	assert.deepEqual(lines.map(stripAnsi), [
		"gpt-5.6-sol | pi-extensions:main* ⇣1 | 40k/1.0m",
		"⑂ pi-extensions:feature/statusline* ⇣2 #7 | infrastructure:fix/alerts #168",
		"019fafa7-29c0-7e99-9f82-5794d5721848",
	]);
	assert.match(
		lines[1],
		/^\x1b\[2m⑂\x1b\[0m \x1b\[38;2;220;220;220mpi-extensions\x1b\[0m\x1b\[2m:\x1b\[0m\x1b\[38;2;86;182;194mfeature\/statusline\x1b\[0m\x1b\[38;2;230;200;0m\*\x1b\[0m \x1b\[38;2;255;176;85m⇣2\x1b\[0m \x1b\[38;2;0;175;80m#7\x1b\[0m/,
	);
});

test("renderStatusline shows ahead/behind together and CI state only for open PRs", () => {
	const worktree = (pr: number, prState: string, prChecks?: "pending" | "success" | "failure") => ({
		path: `/wt/${pr}`,
		repo: "r",
		branch: `b${pr}`,
		dirty: false,
		ahead: 0,
		behind: 0,
		pr,
		prState,
		...(prChecks ? { prChecks } : {}),
	});
	const lines = renderStatusline(
		{
			model: "m",
			cwd: "pi-extensions",
			cwdGit: { branch: "main", dirty: true, ahead: 3, behind: 1 },
			contextTokens: 1,
			contextWindow: 100,
			worktrees: [
				{ ...worktree(1, "OPEN", "success"), ahead: 2 },
				worktree(2, "OPEN", "failure"),
				worktree(3, "OPEN", "pending"),
				worktree(4, "OPEN"),
				worktree(5, "DRAFT", "failure"),
			],
			sessionId: "s",
		},
		200,
	);

	assert.deepEqual(lines.map(stripAnsi).slice(0, 2), [
		"m | pi-extensions:main* ⇡3⇣1 | 1/100",
		"⑂ r:b1 ⇡2 #1 ✓ | r:b2 #2 ✗ | r:b3 #3 ● | r:b4 #4 | r:b5 #5",
	]);
	const palette = STATUSLINE_THEMES.default;
	assert.ok(lines[0].includes(`${palette.ok}⇡3\x1b[0m${palette.caution}⇣1`));
	assert.ok(lines[1].includes(`${palette.ok}✓`));
	assert.ok(lines[1].includes(`${palette.danger}✗`));
	assert.ok(lines[1].includes(`${palette.caution}●`));
});

test("renderStatusline links PR numbers with underlined OSC 8 hyperlinks only when the terminal supports them", () => {
	const url = "https://github.com/hank-warren/pi-extensions/pull/7";
	const data: StatuslineData = {
		model: "gpt-5.6-sol",
		cwd: "pi-extensions",
		cwdGit: null,
		contextTokens: 40_000,
		contextWindow: 1_000_000,
		worktrees: [
			{ path: "/wt", repo: "pi-extensions", branch: "feat/x", dirty: false, ahead: 0, behind: 0, pr: 7, prState: "OPEN", prUrl: url },
		],
		sessionId: "session",
	};

	const linked = renderStatusline({ ...data, hyperlinks: true }, 160)[1];
	assert.ok(
		linked.includes(`\x1b]8;;${url}\x1b\\\x1b[38;2;0;175;80m\x1b[4m#7\x1b[0m\x1b]8;;\x1b\\`),
		"the underlined PR number is wrapped in an OSC 8 link to the PR",
	);
	assert.equal(visibleWidth(linked), visibleWidth(renderStatusline(data, 160)[1]));

	for (const plain of [renderStatusline(data, 160)[1], renderStatusline({ ...data, hyperlinks: false }, 160)[1]]) {
		assert.ok(!plain.includes("\x1b]8;"), "no OSC 8 sequence without hyperlink support");
		assert.ok(!plain.includes("\x1b[4m"), "no underline when the number is not clickable");
	}

	const { prUrl: _prUrl, ...noUrl } = data.worktrees[0];
	assert.ok(!renderStatusline({ ...data, worktrees: [noUrl], hyperlinks: true }, 160)[1].includes("\x1b]8;"));
});

test("renderStatusline marks unknown context usage and respects narrow widths", () => {
	for (const width of [0, 1, 8, 20]) {
		const lines = renderStatusline(
			{
				model: "gpt-5.6-sol",
				cwd: "pi-extensions",
				cwdGit: { branch: "feature/a-very-long-main-branch", dirty: true, ahead: 0, behind: 123 },
				contextTokens: null,
				contextWindow: 1_000_000,
				worktrees: [
					{
						path: "/worktree",
						repo: "repository",
						branch: "feature/a-very-long-branch",
						dirty: true,
						ahead: 0,
						behind: 99,
						pr: 123,
						prState: "OPEN",
					},
				],
				sessionId: "019fafa7-29c0-7e99-9f82-5794d5721848",
			},
			width,
		);

		assert.equal(lines.length, 3);
		for (const line of lines) assert.ok(visibleWidth(line) <= width);
	}

	const summary = renderStatusline(
		{
			model: "model",
			cwd: "repo",
			cwdGit: null,
			contextTokens: null,
			contextWindow: 1_000_000,
			worktrees: [],
			sessionId: "session",
		},
		80,
	)[0];
	assert.match(stripAnsi(summary), /\?\/1\.0m$/);
});

const GATED_DATA: StatuslineData = {
	model: "gpt-5.6-sol",
	thinkingLevel: "high",
	provider: "anthropic-team",
	cwd: "pi-extensions",
	cwdGit: { branch: "main", dirty: false, ahead: 0, behind: 0 },
	contextTokens: 40_000,
	contextWindow: 1_000_000,
	worktrees: [
		{ path: "/wt", repo: "infrastructure", branch: "fix/alerts", dirty: false, ahead: 0, behind: 0, pr: 9, prState: "OPEN" },
	],
	sessionId: "session-id",
	usage: { codex: { weekly: 80 } },
};

test("each disabled element removes exactly its segment, never a stray separator", () => {
	const settings = defaultSettings("/home/hank");
	const full = renderStatusline(GATED_DATA, 160, settings).map(stripAnsi);
	assert.deepEqual(full, [
		"gpt-5.6-sol | pi-extensions:main | 40k/1.0m | \uec81 80",
		"⑂ infrastructure:fix/alerts #9",
		"session-id",
	]);

	const expected: Record<BooleanSettingKey, string[]> = {
		showModel: ["pi-extensions:main | 40k/1.0m | \uec81 80", "⑂ infrastructure:fix/alerts #9", "session-id"],
		// Off by default, so disabling them is a no-op — the enabling tests below cover them.
		showThinking: full,
		showProvider: full,
		showDirectory: ["gpt-5.6-sol | 40k/1.0m | \uec81 80", "⑂ infrastructure:fix/alerts #9", "session-id"],
		showContext: ["gpt-5.6-sol | pi-extensions:main | \uec81 80", "⑂ infrastructure:fix/alerts #9", "session-id"],
		showUsage: ["gpt-5.6-sol | pi-extensions:main | 40k/1.0m", "⑂ infrastructure:fix/alerts #9", "session-id"],
		// No custom values in this fixture, so hiding them changes nothing; the
		// custom-item render tests cover the segment itself.
		showCustomItems: full,
		showWorktrees: ["gpt-5.6-sol | pi-extensions:main | 40k/1.0m | \uec81 80", "session-id"],
		// Changes how PR state is fetched, never what renders.
		prEventStreams: full,
		showSessionId: [
			"gpt-5.6-sol | pi-extensions:main | 40k/1.0m | \uec81 80",
			"⑂ infrastructure:fix/alerts #9",
		],
		showCacheCelebration: full,
	};

	for (const [key, lines] of Object.entries(expected) as [BooleanSettingKey, string[]][]) {
		const rendered = renderStatusline(GATED_DATA, 160, { ...settings, [key]: false }).map(stripAnsi);
		assert.deepEqual(rendered, lines, key);
		for (const line of rendered) {
			assert.doesNotMatch(line, /^\s*\|/, `${key} leaves a leading separator`);
			assert.doesNotMatch(line, /\|\s*$/, `${key} leaves a trailing separator`);
		}
	}
});

test("the provider segment is opt-in and sits between the model and the directory", () => {
	const settings = defaultSettings("/home/hank");

	assert.equal(
		stripAnsi(renderStatusline(GATED_DATA, 160, settings)[0]),
		"gpt-5.6-sol | pi-extensions:main | 40k/1.0m | \uec81 80",
		"a provider in the data changes nothing until the setting is on",
	);

	const on = renderStatusline(GATED_DATA, 160, { ...settings, showProvider: true });
	assert.equal(
		stripAnsi(on[0]),
		"gpt-5.6-sol | anthropic-team | pi-extensions:main | 40k/1.0m | \uec81 80",
	);
	assert.ok(
		on[0].includes(`\x1b[2m | \x1b[0m\x1b[38;2;122;162;200manthropic-team\x1b[0m\x1b[2m | \x1b[0m`),
		"the provider gets its own palette role, not the model's",
	);
});

test("a missing provider drops the segment instead of leaving a separator", () => {
	const settings = { ...defaultSettings("/home/hank"), showProvider: true };
	const off = renderStatusline(GATED_DATA, 160, { ...settings, showProvider: false });

	for (const provider of [undefined, ""]) {
		const rendered = renderStatusline({ ...GATED_DATA, provider }, 160, settings);
		assert.deepEqual(rendered, off, `provider ${JSON.stringify(provider)} renders as if disabled`);
		for (const line of rendered.map(stripAnsi)) {
			assert.doesNotMatch(line, /^\s*\|/, "leading separator");
			assert.doesNotMatch(line, /\|\s*$/, "trailing separator");
		}
	}
});

test("the thinking segment is opt-in and sits between the model and the provider", () => {
	const settings = defaultSettings("/home/hank");

	assert.equal(
		stripAnsi(renderStatusline(GATED_DATA, 160, settings)[0]),
		"gpt-5.6-sol | pi-extensions:main | 40k/1.0m | \uec81 80",
		"a level in the data changes nothing until the setting is on",
	);

	const on = renderStatusline(GATED_DATA, 160, { ...settings, showThinking: true, showProvider: true });
	assert.equal(
		stripAnsi(on[0]),
		"gpt-5.6-sol | high | anthropic-team | pi-extensions:main | 40k/1.0m | \uec81 80",
	);
	assert.ok(
		on[0].includes(`\x1b[2m | \x1b[0m\x1b[38;2;95;176;255mhigh\x1b[0m\x1b[2m | \x1b[0m`),
		"the level gets its own palette role, not the model's",
	);
});

test("thinking off is spelled out; a non-reasoning model drops the segment", () => {
	const settings = { ...defaultSettings("/home/hank"), showThinking: true };

	assert.equal(
		stripAnsi(renderStatusline({ ...GATED_DATA, thinkingLevel: "off" }, 160, settings)[0]),
		"gpt-5.6-sol | thinking off | pi-extensions:main | 40k/1.0m | \uec81 80",
		"a bare 'off' between two ids would mean nothing",
	);

	const off = renderStatusline(GATED_DATA, 160, { ...settings, showThinking: false });
	for (const thinkingLevel of [undefined, ""]) {
		const rendered = renderStatusline({ ...GATED_DATA, thinkingLevel }, 160, settings);
		assert.deepEqual(rendered, off, `level ${JSON.stringify(thinkingLevel)} renders as if disabled`);
		for (const line of rendered.map(stripAnsi)) {
			assert.doesNotMatch(line, /^\s*\|/, "leading separator");
			assert.doesNotMatch(line, /\|\s*$/, "trailing separator");
		}
	}
});

test("the model and provider toggles are independent", () => {
	const settings = defaultSettings("/home/hank");
	const line = stripAnsi(
		renderStatusline(GATED_DATA, 160, { ...settings, showModel: false, showProvider: true })[0],
	);

	assert.equal(line, "anthropic-team | pi-extensions:main | 40k/1.0m | \uec81 80");
	assert.doesNotMatch(line, /^\s*\|/);
});

test("disabling every element still renders one stable footer row", () => {
	const settings = defaultSettings("/home/hank");
	const off = { ...settings } as ReturnType<typeof defaultSettings>;
	for (const key of [
		"showModel",
		"showThinking",
		"showProvider",
		"showDirectory",
		"showContext",
		"showUsage",
		"showWorktrees",
		"showSessionId",
		"showCacheCelebration",
	] as BooleanSettingKey[]) {
		off[key] = false;
	}
	assert.deepEqual(renderStatusline(GATED_DATA, 160, off), [""]);
	assert.deepEqual(renderStatusline(GATED_DATA, 0, off), [""]);
});

test("line counts shrink cleanly from three rows to one", () => {
	const settings = defaultSettings("/home/hank");
	const counts = [
		[settings, 3],
		[{ ...settings, showWorktrees: false }, 2],
		[{ ...settings, showWorktrees: false, showSessionId: false }, 1],
	] as const;

	for (const [candidate, expected] of counts) {
		assert.equal(renderStatusline(GATED_DATA, 160, candidate).length, expected);
		assert.equal(renderStatusline(GATED_DATA, 0, candidate).length, expected, "width 0 keeps the row count");
	}
});

test("the cache celebration is gated and never orphaned on a badge-only line", () => {
	const settings = defaultSettings("/home/hank");
	const data = { ...GATED_DATA, cacheCelebration: { percent: 96, frame: 0 } };

	assert.match(stripAnsi(renderStatusline(data, 160, settings)[0]), /⚡96%·CACHE·HIT$/);
	assert.doesNotMatch(
		stripAnsi(renderStatusline(data, 160, { ...settings, showCacheCelebration: false })[0]),
		/CACHE/,
	);

	const noSummary = {
		...settings,
		showModel: false,
		showDirectory: false,
		showContext: false,
		showUsage: false,
		showWorktrees: false,
	};
	assert.deepEqual(renderStatusline(data, 160, noSummary).map(stripAnsi), ["session-id"]);
});

test("themes recolour every element without changing the rendered text", () => {
	// showThinking and showProvider are opt-in, so the theme sweep has to enable
	// them to cover their roles.
	const settings = { ...defaultSettings("/home/hank"), showThinking: true, showProvider: true };
	const data = { ...GATED_DATA, cacheCelebration: { percent: 96, frame: 0 } };
	const plain = renderStatusline(data, 160, settings).map(stripAnsi);
	const seen = new Set<string>();

	for (const theme of THEME_NAMES) {
		const lines = renderStatusline(data, 160, { ...settings, theme });
		assert.deepEqual(lines.map(stripAnsi), plain, `${theme} must not change the text`);
		assert.equal(seen.has(lines.join("\n")), false, `${theme} must differ from every other theme`);
		seen.add(lines.join("\n"));

		const palette = STATUSLINE_THEMES[theme];
		assert.ok(lines[0].startsWith(palette.model), `${theme} colours the model`);
		assert.ok(lines[0].includes(palette.thinking), `${theme} colours the thinking level`);
		assert.ok(lines[0].includes(palette.provider), `${theme} colours the provider`);
		assert.ok(lines[0].includes(palette.branch), `${theme} colours the branch`);
		assert.ok(lines[2].startsWith(palette.dim), `${theme} dims the session id`);
		assert.ok(lines[0].includes(palette.celebration[0]), `${theme} colours the cache badge`);
		assert.ok(
			renderStatusline({ ...data, cacheCelebration: { percent: 96, frame: 1 } }, 160, {
				...settings,
				theme,
			})[0].includes(palette.celebration[1]),
			`${theme} alternates the badge colour`,
		);
	}

	// An unknown theme must render, not crash or blank out.
	assert.deepEqual(
		renderStatusline(data, 160, { ...settings, theme: "bogus" as never }),
		renderStatusline(data, 160, settings),
	);
});

test("the default theme is byte-identical to the pre-theme palette", () => {
	const settings = defaultSettings("/home/hank");
	const line = renderStatusline(GATED_DATA, 160, settings)[0];
	assert.ok(line.startsWith("\x1b[38;2;0;153;255mgpt-5.6-sol\x1b[0m\x1b[2m | \x1b[0m"));
	assert.ok(line.includes("\x1b[38;2;86;182;194mmain\x1b[0m"));
	assert.ok(line.includes("\x1b[38;2;0;175;80m40k\x1b[0m"));
});

test("a crowded row stays flat with | separators, prioritizes urgent PRs, and expands at the exact full width", () => {
	const settings = { ...defaultSettings("/home/test"), repoAliases: { infrastructure: "infra" } };
	const base = GATED_DATA.worktrees[0];
	const data: StatuslineData = {
		...GATED_DATA,
		worktrees: [
			{ ...base, branch: "feature/deploy-images-digests", pr: 719, prChecks: "success", dirty: true, ahead: 2 },
			{ ...base, repo: "mre", branch: "fix/rehearsal", pr: 33699, prChecks: "failure" },
			{ ...base, branch: "feature/ansibleforms-ara", pr: undefined, dirty: true, ahead: 1, behind: 13 },
			{ ...base, repo: "mre", branch: "users/界", pr: undefined },
			{ ...base, branch: "chore/cleanup", pr: 720, prChecks: "pending" },
		],
	};
	const row = (width: number) => stripAnsi(renderStatusline(data, width, settings)[1]);
	const full = row(500);
	const compactWithSync =
		"⑂ mre:#33699 ✗ | infra:#720 ● | infra:#719* ⇡2 ✓ | infra:ansibleforms-ara* ⇡1⇣13 | mre:users/界";
	const compactNoSync = "⑂ mre:#33699 ✗ | infra:#720 ● | infra:#719* ✓ | infra:ansibleforms-ara* | mre:users/界";
	assert.match(full, /infra:feature\/deploy-images-digests\* ⇡2 #719 ✓/);
	assert.equal(row(visibleWidth(full) - 1), compactWithSync);
	assert.equal(row(visibleWidth(compactWithSync)), compactWithSync);
	assert.equal(row(visibleWidth(compactWithSync) - 1), compactNoSync);
	assert.equal(row(visibleWidth(compactNoSync)), compactNoSync);
	assert.equal(row(visibleWidth(full)), full);
	assert.equal(
		row(visibleWidth(compactNoSync) - 1),
		"⑂ mre:#33699 ✗ | infra:#720 ● | infra:#719* ✓ | infra:ansibleforms-ara* | +1 branch",
	);
	assert.equal(
		row(visibleWidth("⑂ mre:#33699 ✗ | infra:#720 ● | infra:#719* ✓ | +2 branches")),
		"⑂ mre:#33699 ✗ | infra:#720 ● | infra:#719* ✓ | +2 branches",
	);
});

test("same-named repositories get distinct headings even without hyperlinks", () => {
	const checkout = (parent: string, pr = 42) => ({
		...GATED_DATA.worktrees[0],
		repo: "api",
		commonDir: "/src/" + parent + "/api/.git",
		branch: "feature/a-long-branch-name-for-compact-mode",
		pr,
	});
	const data = { ...GATED_DATA, worktrees: [checkout("one"), checkout("two"), checkout("one", 43)] };
	const row = (width: number) => stripAnsi(renderStatusline(data, width)[1]);
	assert.equal(row(60), "⑂ one/api:#42 | two/api:#42 | one/api:#43");
	assert.match(row(300), /one\/api:feature.*two\/api:feature/);
	data.worktrees = [checkout("one/src"), checkout("two/src")];
	const settings = { ...defaultSettings("/home/test"), repoAliases: { api: "svc" } };
	assert.equal(stripAnsi(renderStatusline(data, 60, settings)[1]), "⑂ one/src/svc:#42 | two/src/svc:#42");
	data.worktrees.pop();
	assert.equal(stripAnsi(renderStatusline(data, 20, settings)[1]), "⑂ svc:#42");
});

test("compact overflow summarizes hidden items by state and never clips a clickable PR", () => {
	const url = "https://github.com/example/r/pull/719";
	const data: StatuslineData = {
		...GATED_DATA,
		hyperlinks: true,
		worktrees: Array.from({ length: 13 }, (_, i) => ({
			...GATED_DATA.worktrees[0],
			repo: "r",
			pr: 719 + i,
			prUrl: url.replace("719", String(719 + i)),
		})),
	};
	const row = (width: number) => renderStatusline(data, width)[1];
	const linked = row(visibleWidth("⑂ r:#719 | +12 PRs"));
	assert.ok(linked.includes("\x1b]8;;" + url + "\x1b\\"));
	assert.ok(linked.includes("#719\x1b[0m\x1b]8;;\x1b\\"));
	assert.ok(stripAnsi(linked).endsWith(" | +12 PRs"));
	assert.equal(stripAnsi(row(17)), "⑂ +13 PRs");
	for (let width = 0; width <= 100; width++) {
		const line = row(width);
		assert.ok(visibleWidth(line) <= width);
		assert.equal(line.split("\x1b]8;;").length - 1, (line.match(/#\d{3}/g) ?? []).length * 2);
	}
});

test("crowded multi-PR sessions show failing and pending PRs first with typed overflow buckets", () => {
	const base = GATED_DATA.worktrees[0];
	const data: StatuslineData = {
		...GATED_DATA,
		worktrees: [
			...Array.from({ length: 9 }, (_, i) => ({
				...base,
				repo: "infra",
				branch: `feat/green-${i}`,
				pr: 700 + i,
				prState: "OPEN",
				prChecks: "success" as const,
			})),
			{ ...base, repo: "rel", branch: "feat/broken", pr: 893, prState: "OPEN", prChecks: "failure" },
			{ ...base, repo: "rel", branch: "feat/running", pr: 894, prState: "OPEN", prChecks: "pending" },
			{ ...base, repo: "freeuse", branch: "freeuse-browser", pr: undefined, ahead: 1, behind: 11 },
			{ ...base, repo: "freeuse", branch: "freeuse-mac", pr: undefined, ahead: 1, behind: 11 },
		],
	};
	const line = stripAnsi(renderStatusline(data, 100)[1]);
	assert.ok(line.startsWith("⑂ rel:#893 ✗ | rel:#894 ● | "));
	assert.match(line, /\|\s\+\d+ ✓ · 2 branches$/);
	assert.ok(visibleWidth(line) <= 100);
});

test("GitHub stacks render as one clickable item and collapse duplicate worktrees in the same stack", () => {
	const stackUrl = "https://github.com/fezcodev/freeuse/stack/7";
	const base = GATED_DATA.worktrees[0];
	const data: StatuslineData = {
		...GATED_DATA,
		hyperlinks: true,
		worktrees: [
			{
				...base,
				path: "/wt/layer1",
				commonDir: "/repos/freeuse/.git",
				repo: "freeuse",
				branch: "layer1",
				dirty: false,
				pr: 10,
				prState: "OPEN",
				prChecks: "success",
				stack: { key: "#7", number: 7, url: stackUrl, activeCount: 3, totalCount: 3, position: 1, checks: "success" },
			},
			{
				...base,
				path: "/wt/layer2",
				commonDir: "/repos/freeuse/.git",
				repo: "freeuse",
				branch: "layer2",
				dirty: true,
				pr: 11,
				prState: "OPEN",
				prChecks: "failure",
				stack: { key: "#7", number: 7, url: stackUrl, activeCount: 3, totalCount: 3, position: 2, checks: "failure" },
			},
			{
				...base,
				path: "/wt/other",
				commonDir: "/repos/mre/.git",
				repo: "mre",
				branch: "feature/catfood-backend-rehearsal",
				pr: 33699,
				prState: "OPEN",
				prChecks: "success",
			},
		],
	};

	const full = renderStatusline(data, 160)[1];
	assert.equal(
		stripAnsi(renderStatusline({ ...data, hyperlinks: false }, 160)[1]),
		"⑂ freeuse:stack #7* (3) ✗ | mre:feature/catfood-backend-rehearsal #33699 ✓",
	);
	assert.ok(full.includes(`\x1b]8;;${stackUrl}\x1b\\`));

	const compact = renderStatusline(data, 50)[1];
	assert.equal(
		stripAnsi(renderStatusline({ ...data, hyperlinks: false }, 50)[1]),
		"⑂ freeuse:stack #7* ✗ | mre:#33699 ✓",
	);
	assert.ok(compact.includes(`\x1b]8;;${stackUrl}\x1b\\`));

	// Local unsubmitted stack keeps the branch name and its [position/total] tag.
	const localData: StatuslineData = {
		...GATED_DATA,
		worktrees: [
			{
				...base,
				repo: "freeuse",
				branch: "feat/api-routes",
				pr: undefined,
				stack: { key: "local:main:auth/api-routes/ui", activeCount: 3, totalCount: 3, position: 2 },
			},
		],
	};
	assert.equal(stripAnsi(renderStatusline(localData, 120)[1]), "⑂ freeuse:feat/api-routes [2/3]");
	assert.equal(stripAnsi(renderStatusline(localData, 28)[1]), "⑂ freeuse:api-routes [2/3]");
});

test("worktree repo names honour configured aliases", () => {
	const settings = defaultSettings("/home/hank");
	assert.equal(
		stripAnsi(renderStatusline(GATED_DATA, 160, settings)[1]),
		"⑂ infrastructure:fix/alerts #9",
		"aliases are empty by default",
	);
	assert.equal(
		stripAnsi(renderStatusline(GATED_DATA, 160, { ...settings, repoAliases: { infrastructure: "infra" } })[1]),
		"⑂ infra:fix/alerts #9",
	);
});

test("resolveServiceTierStatus reads only cpa-service-tier and strips ANSI", () => {
	assert.equal(resolveServiceTierStatus(new Map()), undefined);
	assert.equal(resolveServiceTierStatus(new Map([["other", "fast"]])), undefined);
	assert.equal(resolveServiceTierStatus(new Map([["cpa-service-tier", "\x1b[33mfast\x1b[39m"]])), "fast");
	assert.equal(resolveServiceTierStatus(new Map([["cpa-service-tier", "\x1b[33multrafast\x1b[39m"]])), "ultrafast");
	assert.equal(resolveServiceTierStatus(new Map([["cpa-service-tier", "priority"]])), "fast");
	assert.equal(resolveServiceTierStatus(new Map([["cpa-service-tier", "unknown"]])), undefined);
});

test("renderStatusline shows ⚡ for fast and ⚡⚡⚡ for ultrafast beside the model name", () => {
	const settings = defaultSettings("/home/hank");
	const palette = STATUSLINE_THEMES[settings.theme];
	const fastLine = renderStatusline({ ...GATED_DATA, serviceTier: "fast" }, 160, settings)[0];
	const ultraLine = renderStatusline({ ...GATED_DATA, serviceTier: "ultrafast" }, 160, settings)[0];

	assert.ok(stripAnsi(fastLine).startsWith("gpt-5.6-sol ⚡ | "));
	assert.ok(fastLine.includes(`${palette.caution}⚡\x1b[0m`));
	assert.ok(stripAnsi(ultraLine).startsWith("gpt-5.6-sol ⚡⚡⚡ | "));
	assert.ok(ultraLine.includes(`${palette.caution}⚡⚡⚡\x1b[0m`));

	const hiddenModel = renderStatusline({ ...GATED_DATA, serviceTier: "ultrafast" }, 160, {
		...settings,
		showModel: false,
	})[0];
	assert.doesNotMatch(stripAnsi(hiddenModel), /⚡/);
});
