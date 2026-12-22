import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	applyFastModelSelection,
	applyModelSelection,
	applySettingChange,
	applyTimeoutInput,
	buildFastModelItems,
	buildModelItems,
	buildSettingItems,
	concurrencyValues,
	denialItem,
	FAST_REVIEWER_MODE_ID,
	RECENT_DENIALS_ID,
	filterModelItems,
	formatTimeout,
	parseTimeoutInput,
	systemPromptValue,
	type MenuModel,
	type ReviewerSettings,
} from "../settings-menu.ts";

const HOME = "/home/tester";

function settings(overrides: Partial<ReviewerSettings> = {}): ReviewerSettings {
	return {
		enabled: true,
		approvalMode: "auto",
		reviewer: { provider: "openai-codex", model: "gpt-5.6-luna", reasoningEffort: "medium", timeoutMs: 30_000 },
		reviewConcurrency: 4,
		systemPromptSource: { kind: "file", path: `${HOME}/.pi/agent/pi-auto-permissions/system-prompt.md` },
		...overrides,
	};
}

function values(items: ReturnType<typeof buildSettingItems>): Record<string, string> {
	return Object.fromEntries(items.map((item) => [item.id, item.currentValue]));
}

describe("settings rows", () => {
	test("shows every configured value", () => {
		const items = buildSettingItems(settings(), {}, HOME);
		assert.deepEqual(items.map((item) => item.id), [
			"enabled",
			"approvalMode",
			"reviewerModel",
			"reasoningEffort",
			"timeoutMs",
			"reviewConcurrency",
			"fastReviewerMode",
			"fastReviewerModel",
			"systemPrompt",
		]);
		assert.deepEqual(values(items), {
			enabled: "on",
			approvalMode: "auto",
			reviewerModel: "openai-codex/gpt-5.6-luna",
			reasoningEffort: "medium",
			timeoutMs: "30s",
			reviewConcurrency: "4",
			fastReviewerMode: "off",
			fastReviewerModel: "(unset)",
			systemPrompt: "~/.pi/agent/pi-auto-permissions/system-prompt.md",
		});
	});

	test("falls back to the loader defaults when no reviewer is configured", () => {
		const items = buildSettingItems(
			settings({ enabled: false, reviewer: undefined, systemPromptSource: { kind: "builtin" } }),
			{},
			HOME,
		);
		assert.deepEqual(values(items), {
			enabled: "off",
			approvalMode: "auto",
			reviewerModel: "(unset)",
			reasoningEffort: "low",
			timeoutMs: "30s",
			reviewConcurrency: "4",
			fastReviewerMode: "off",
			fastReviewerModel: "(unset)",
			systemPrompt: "(built-in default)",
		});
	});

	test("fast reviewer mode and decision model selection update settings cleanly", () => {
		// Enabling mode before picking a model fails with a clear message.
		const noModel = applySettingChange(settings(), FAST_REVIEWER_MODE_ID, "shadow");
		assert.equal(noModel.kind, "error");

		// Picking a decision model for the first time defaults mode to shadow.
		const picked = applyFastModelSelection(settings(), "openai/gpt-6-luna");
		assert.equal(picked.kind, "settings");
		assert.deepEqual(picked.kind === "settings" && picked.settings.fastReviewer, {
			mode: "shadow",
			provider: "openai",
			model: "gpt-6-luna",
		});

		// Cycling mode updates mode while preserving provider/model.
		const active = applySettingChange(
			picked.kind === "settings" ? picked.settings : settings(),
			FAST_REVIEWER_MODE_ID,
			"active",
		);
		assert.equal(active.kind, "settings");
		assert.equal(active.kind === "settings" && active.settings.fastReviewer?.mode, "active");
		assert.equal(active.kind === "settings" && active.settings.fastReviewer?.model, "gpt-6-luna");

		// Unavailable configured decision model is pinned first.
		const items = buildFastModelItems(
			[{ provider: "opencode", id: "jev-1.14", name: "Jev 1.14", contextWindow: 64_000 }],
			settings({ fastReviewer: { mode: "shadow", provider: "openai", model: "gpt-6-luna" } }),
		);
		assert.equal(items[0]?.value, "openai/gpt-6-luna");
		assert.match(items[0]?.label ?? "", /unavailable/u);
		assert.equal(items[1]?.value, "opencode/jev-1.14");
	});

	test("the system prompt row is read-only", () => {
		const row = buildSettingItems(settings(), {}, HOME).find((item) => item.id === "systemPrompt");
		assert.ok(row);
		assert.equal(row.values, undefined);
		assert.equal(row.submenu, undefined);
	});

	test("reports where the active prompt came from", () => {
		assert.equal(systemPromptValue({ kind: "builtin" }, HOME), "(built-in default)");
		assert.equal(systemPromptValue({ kind: "inline" }, HOME), "(inline in config)");
		assert.equal(systemPromptValue({ kind: "file", path: `${HOME}/prompt.md` }, HOME), "~/prompt.md");
		assert.equal(systemPromptValue({ kind: "file", path: "/etc/prompt.md" }, HOME), "/etc/prompt.md");
	});
});

describe("enabled toggle", () => {
	test("turning it off updates the snapshot", () => {
		const change = applySettingChange(settings(), "enabled", "off");
		assert.equal(change.kind, "settings");
		assert.equal(change.kind === "settings" && change.settings.enabled, false);
	});

	test("re-selecting the current value is a no-op", () => {
		assert.equal(applySettingChange(settings(), "enabled", "on").kind, "ignored");
	});

	test("an unknown value is rejected", () => {
		assert.equal(applySettingChange(settings(), "enabled", "maybe").kind, "error");
	});

	test("approval mode cycles through the modes and rejects anything else", () => {
		const row = buildSettingItems(settings(), {}, HOME).find((item) => item.id === "approvalMode");
		assert.deepEqual(row?.values, ["auto", "careful", "afk"]);
		const change = applySettingChange(settings(), "approvalMode", "afk");
		assert.equal(change.kind, "settings");
		assert.equal(change.kind === "settings" && change.settings.approvalMode, "afk");
		assert.equal(applySettingChange(settings(), "approvalMode", "auto").kind, "ignored");
		assert.equal(applySettingChange(settings(), "approvalMode", "yolo").kind, "error");
	});
});

describe("thinking level", () => {
	const unsupported: MenuModel = {
		provider: "openai-codex",
		id: "gpt-5.6-luna",
		thinkingLevelMap: { xhigh: null, high: "high" },
	};

	test("saves with a warning when the model marks the level unsupported", () => {
		const change = applySettingChange(settings(), "reasoningEffort", "xhigh", unsupported);
		assert.equal(change.kind, "warn");
		assert.equal(change.kind === "warn" && change.settings.reviewer?.reasoningEffort, "xhigh");
		assert.match(change.kind === "warn" ? change.message : "", /does not support thinking level "xhigh"/);
	});

	test("saves quietly when the model supports the level", () => {
		const change = applySettingChange(settings(), "reasoningEffort", "high", unsupported);
		assert.equal(change.kind, "settings");
	});

	test("saves quietly when the model declares no level map", () => {
		const model: MenuModel = { provider: "openai-codex", id: "gpt-5.6-luna" };
		assert.equal(applySettingChange(settings(), "reasoningEffort", "xhigh", model).kind, "settings");
	});

	test("rejects an unknown level", () => {
		assert.equal(applySettingChange(settings(), "reasoningEffort", "turbo").kind, "error");
	});

	test("requires a reviewer model first", () => {
		const change = applySettingChange(settings({ reviewer: undefined }), "reasoningEffort", "high");
		assert.equal(change.kind, "error");
		assert.equal(change.kind === "error" && change.message, "Select a reviewer model first");
	});
});

describe("timeout", () => {
	test("parses seconds, bare numbers and milliseconds", () => {
		assert.deepEqual(parseTimeoutInput("30"), { timeoutMs: 30_000 });
		assert.deepEqual(parseTimeoutInput("30s"), { timeoutMs: 30_000 });
		assert.deepEqual(parseTimeoutInput(" 2.5s "), { timeoutMs: 2_500 });
		assert.deepEqual(parseTimeoutInput("45000ms"), { timeoutMs: 45_000 });
		assert.deepEqual(parseTimeoutInput("30 S"), { timeoutMs: 30_000 });
	});

	test("rejects values outside the loader's window", () => {
		assert.ok("error" in parseTimeoutInput("0.5s"));
		assert.ok("error" in parseTimeoutInput("301s"));
		assert.ok("error" in parseTimeoutInput("999ms"));
	});

	test("rejects unparsable input", () => {
		for (const input of ["", "abc", "30 s x", "-30", "30sec"]) {
			assert.ok("error" in parseTimeoutInput(input), input);
		}
	});

	test("rejects a fractional millisecond value", () => {
		assert.ok("error" in parseTimeoutInput("2.0005s"));
	});

	test("formats for the value column", () => {
		assert.equal(formatTimeout(30_000), "30s");
		assert.equal(formatTimeout(2_500), "2.5s");
		assert.equal(formatTimeout(1_000), "1s");
		assert.equal(formatTimeout(90_000), "1m 30s");
		assert.equal(formatTimeout(120_000), "2m");
	});

	test("applies a valid edit and ignores an unchanged one", () => {
		const change = applyTimeoutInput(settings(), "45s");
		assert.equal(change.kind === "settings" && change.settings.reviewer?.timeoutMs, 45_000);
		assert.equal(applyTimeoutInput(settings(), "30s").kind, "ignored");
	});

	test("requires a reviewer model first", () => {
		const change = applyTimeoutInput(settings({ reviewer: undefined }), "45s");
		assert.equal(change.kind, "error");
		assert.equal(change.kind === "error" && change.message, "Select a reviewer model first");
	});
});

describe("parallel reviews", () => {
	test("cycles through the presets, keeping a hand-written value in the cycle", () => {
		assert.deepEqual(concurrencyValues(4), ["1", "2", "4", "8", "16"]);
		assert.deepEqual(concurrencyValues(6), ["1", "2", "4", "6", "8", "16"]);
		const row = buildSettingItems(settings({ reviewConcurrency: 6 }), {}, HOME).find((item) => item.id === "reviewConcurrency");
		assert.equal(row?.currentValue, "6");
		assert.deepEqual(row?.values, ["1", "2", "4", "6", "8", "16"]);
	});

	test("applies a valid edit without needing a reviewer model, and ignores an unchanged one", () => {
		const change = applySettingChange(settings({ reviewer: undefined }), "reviewConcurrency", "1");
		assert.equal(change.kind, "settings");
		assert.equal(change.kind === "settings" && change.settings.reviewConcurrency, 1);
		assert.deepEqual(applySettingChange(settings(), "reviewConcurrency", "4"), { kind: "ignored" });
	});

	test("rejects values the loader would reject", () => {
		for (const value of ["0", "17", "2.5", "many"]) {
			assert.equal(applySettingChange(settings(), "reviewConcurrency", value).kind, "error", value);
		}
	});
});

describe("model picker", () => {
	const available: MenuModel[] = [
		{ provider: "openai-codex", id: "gpt-5.6-luna", name: "GPT-5.6 Luna", contextWindow: 272_000 },
		{ provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000 },
		{ provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5", contextWindow: 200_000 },
	];

	test("sorts by provider then id", () => {
		const items = buildModelItems(available, settings());
		assert.deepEqual(items.map((item) => item.value), [
			"anthropic/claude-haiku-4-5",
			"anthropic/claude-sonnet-4-6",
			"openai-codex/gpt-5.6-luna",
		]);
		assert.match(items[0]?.description ?? "", /Claude Haiku 4\.5 · 200k ctx/);
	});

	test("does not duplicate an available configured reviewer", () => {
		const items = buildModelItems(available, settings());
		assert.equal(items.filter((item) => item.value === "openai-codex/gpt-5.6-luna").length, 1);
	});

	test("pins a configured reviewer the registry does not know", () => {
		const items = buildModelItems(
			available,
			settings({
				reviewer: { provider: "openai-codex-free", model: "gpt-5.6-luna", reasoningEffort: "low", timeoutMs: 30_000 },
			}),
		);
		assert.equal(items[0]?.value, "openai-codex-free/gpt-5.6-luna");
		assert.match(items[0]?.label ?? "", /\(configured, unavailable\)/);
		assert.equal(items.length, available.length + 1);
	});

	test("filters on any part of the row, not just a value prefix", () => {
		const items = buildModelItems(available, settings());
		assert.deepEqual(filterModelItems(items, "luna").map((item) => item.value), ["openai-codex/gpt-5.6-luna"]);
		assert.deepEqual(filterModelItems(items, "haiku").map((item) => item.value), ["anthropic/claude-haiku-4-5"]);
		assert.equal(filterModelItems(items, "").length, items.length);
		assert.equal(filterModelItems(items, "nope").length, 0);
	});

	test("selecting a model keeps the existing thinking level and timeout", () => {
		const change = applyModelSelection(settings(), "anthropic/claude-sonnet-4-6");
		assert.deepEqual(change.kind === "settings" ? change.settings.reviewer : undefined, {
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			reasoningEffort: "medium",
			timeoutMs: 30_000,
		});
	});

	test("selecting a model with no reviewer configured seeds the loader defaults", () => {
		const change = applyModelSelection(settings({ reviewer: undefined }), "anthropic/claude-sonnet-4-6");
		assert.deepEqual(change.kind === "settings" ? change.settings.reviewer : undefined, {
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			reasoningEffort: "low",
			timeoutMs: 30_000,
		});
	});

	test("re-selecting the configured model is a no-op", () => {
		assert.equal(applyModelSelection(settings(), "openai-codex/gpt-5.6-luna").kind, "ignored");
	});

	test("model ids containing a slash round-trip", () => {
		const change = applyModelSelection(settings(), "openrouter/meta/llama-4");
		assert.deepEqual(change.kind === "settings" ? change.settings.reviewer?.model : undefined, "meta/llama-4");
	});

	test("rejects a value that is not provider/model", () => {
		assert.equal(applyModelSelection(settings(), "bare-model").kind, "error");
	});
});

describe("submenu-owned rows", () => {
	test("the settings list change hook ignores ids the submenus commit themselves", () => {
		assert.equal(applySettingChange(settings(), "reviewerModel", "anthropic/claude-sonnet-4-6").kind, "ignored");
		assert.equal(applySettingChange(settings(), "timeoutMs", "45s").kind, "ignored");
		assert.equal(applySettingChange(settings(), "systemPrompt", "whatever").kind, "ignored");
	});
});

describe("recent denials row", () => {
	const settings = { enabled: true, approvalMode: "auto", reviewConcurrency: 4, systemPromptSource: { kind: "builtin" } } as const;

	test("appears only when the submenu is wired, with the count as its value", () => {
		const submenu = (() => { throw new Error("unused"); }) as never;
		const withDenials = buildSettingItems(settings, { recentDenials: submenu }, "/home/u", 7);
		const row = withDenials.find((item) => item.id === RECENT_DENIALS_ID);
		assert.ok(row, "row present when submenu provided");
		assert.equal(row.currentValue, "7");
		assert.equal(row.label, "Recent denials");

		const without = buildSettingItems(settings, {}, "/home/u");
		assert.equal(without.some((item) => item.id === RECENT_DENIALS_ID), false);
	});

	test("denialItem truncates long commands and names gate, verdict, and reason", () => {
		const denial = {
			id: "d1",
			ts: "2026-08-25T00:00:00Z",
			gateLabel: "Force push",
			command: `git push --force origin main ${"x".repeat(100)}`,
			verdict: "block",
			reason: "history rewrite was not requested",
			markedWrong: false,
		};
		const item = denialItem(denial);
		assert.equal(item.value, "d1");
		assert.ok(item.label.length <= 70);
		assert.ok(item.label.endsWith("…"));
		assert.equal(item.description, "Force push · block · history rewrite was not requested");
		assert.equal(
			denialItem({ ...denial, markedWrong: true }).description,
			"marked wrong · Force push · block · history rewrite was not requested",
		);
	});
});
