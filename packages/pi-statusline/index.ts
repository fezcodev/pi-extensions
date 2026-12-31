import { homedir } from "node:os";
import { basename } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getSelectListTheme,
	getSettingsListTheme,
} from "@earendil-works/pi-coding-agent";
import { getCapabilities, hyperlink, SettingsList, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	CacheCelebrationController,
	type CacheCelebrationSnapshot,
	triggerCacheCelebrationForMessage,
} from "./cache-celebration.ts";
import { CelebrationPreview, trackSelectedLabel } from "./celebration-preview.ts";
import { DEFAULT_CELEBRATION_STYLE, renderCacheBadge } from "./celebration-styles.ts";
import {
	CUSTOM_ITEMS_REQUEST_EVENT,
	type CustomItemRegistration,
	type CustomItemsRequest,
	CustomItemsTracker,
} from "./custom.ts";
import { buildCustomItemSetupPrompt } from "./custom-setup.ts";
import { PullRequestEventStreams } from "./pr-events.ts";
import { FullRedrawScheduler } from "./redraw.ts";
import {
	applySettingChange,
	buildSettingItems,
	CACHE_CELEBRATION_LABEL,
	createAliasSubmenu,
	createCustomItemsSubmenu,
	createWorktreeRootSubmenu,
} from "./settings-menu.ts";
import {
	changedSettingKeys,
	collapseHome,
	defaultSettings,
	repoAlias,
	SettingsStore,
	type StatuslineSettings,
} from "./settings.ts";
import { resolvePalette, type StatuslinePalette, STATUSLINE_THEMES } from "./themes.ts";
import { type UsageSnapshot, usageBand, UsageTracker } from "./usage.ts";
import {
	type GitRepositoryStatus,
	type PullRequestChecks,
	readGitStatus,
	type SessionWorktree,
	SessionWorktreeTracker,
} from "./worktrees.ts";

export type ServiceTierIndicator = "fast" | "ultrafast";

const WORKTREES_CLEARED = "pi-statusline:worktrees-cleared";
const SERVICE_TIER_STATUS_KEY = "cpa-service-tier";
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

/** Read the CPA service-tier extension status and map it to a model badge. */
export function resolveServiceTierStatus(
	statuses: ReadonlyMap<string, string>,
): ServiceTierIndicator | undefined {
	const raw = statuses.get(SERVICE_TIER_STATUS_KEY);
	if (!raw) return undefined;
	const normalized = raw.replace(ANSI_SGR_RE, "").trim().toLowerCase();
	if (normalized === "ultrafast" || normalized === "⚡⚡⚡") return "ultrafast";
	if (normalized === "fast" || normalized === "priority" || normalized === "⚡") return "fast";
	return undefined;
}

export interface StatuslineData {
	model: string;
	/** Active CPA service tier for the model; renders as ⚡ or ⚡⚡⚡ beside the model name. */
	serviceTier?: ServiceTierIndicator;
	/** Thinking level of the active model; absent when the model cannot reason. */
	thinkingLevel?: string;
	/** Provider id of the active model; absent when there is no model. */
	provider?: string;
	cwd: string;
	cwdGit: GitRepositoryStatus | null;
	contextTokens: number | null;
	contextWindow: number;
	worktrees: SessionWorktree[];
	sessionId: string;
	cacheCelebration?: CacheCelebrationSnapshot;
	usage?: UsageSnapshot;
	/** Rendered output of each enabled custom item, in configuration order. */
	customValues?: string[];
	/** Whether the terminal renders OSC 8 hyperlinks; PR numbers link to their PR when true. */
	hyperlinks?: boolean;
}

const RESET = "\x1b[0m";
const UNDERLINE = "\x1b[4m";
const DEFAULT_PALETTE = STATUSLINE_THEMES.default;

function styled(style: string, text: string): string {
	return `${style}${text}${RESET}`;
}

const CLAUDE_ICON = "\uec82";
const OPENAI_ICON = "\uec81";

function bandColor(remaining: number, palette: StatuslinePalette): string {
	return { green: palette.ok, yellow: palette.warn, orange: palette.caution, red: palette.danger }[
		usageBand(remaining)
	];
}

export function renderUsageSegment(
	usage: UsageSnapshot,
	palette: StatuslinePalette = DEFAULT_PALETTE,
): string | undefined {
	const percent = (remaining: number) => styled(bandColor(remaining, palette), `${remaining}`);
	const dot = styled(palette.dim, "\u00b7");
	const parts: string[] = [];
	if (usage.claude) {
		// A window the account does not have takes no slot: a plan without a
		// 5-hour limit renders weekly, then scoped weekly.
		const claude = [usage.claude.fiveHour, usage.claude.sevenDay, usage.claude.scopedWeekly]
			.filter((remaining): remaining is number => remaining !== undefined)
			.map(percent)
			.join(dot);
		if (claude.length > 0) parts.push(`${styled(palette.text, CLAUDE_ICON)} ${claude}`);
	}
	if (usage.codex) {
		// Shortest window first, mirroring Claude. Plans without a 5-hour limit
		// leave that slot empty and keep rendering the single long-window number.
		const codex = [usage.codex.fiveHour, usage.codex.weekly]
			.filter((remaining): remaining is number => remaining !== undefined)
			.map(percent)
			.join(dot);
		if (codex.length > 0) parts.push(`${styled(palette.text, OPENAI_ICON)} ${codex}`);
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}

function contextColor(contextTokens: number, contextWindow: number, palette: StatuslinePalette): string {
	const percent = contextWindow > 0 ? Math.floor((contextTokens * 100) / contextWindow) : 0;
	if (percent >= 90) return palette.danger;
	if (percent >= 70) return palette.warn;
	if (percent >= 50) return palette.caution;
	return palette.ok;
}

export function formatTokenCount(tokens: number): string {
	const safeTokens = Math.max(0, Math.round(tokens));
	if (safeTokens >= 1_000_000) return `${(safeTokens / 1_000_000).toFixed(1)}m`;
	if (safeTokens >= 1_000) {
		const thousands = safeTokens / 1_000;
		return `${thousands < 10 && !Number.isInteger(thousands) ? thousands.toFixed(1) : Math.round(thousands)}k`;
	}
	return `${safeTokens}`;
}

function renderGitMarkers(status: GitRepositoryStatus, palette: StatuslinePalette, showSync = true): string {
	let markers = status.dirty ? styled(palette.warn, "*") : "";
	if (showSync && (status.ahead > 0 || status.behind > 0)) {
		markers += " ";
		if (status.ahead > 0) markers += styled(palette.ok, `⇡${status.ahead}`);
		if (status.behind > 0) markers += styled(palette.caution, `⇣${status.behind}`);
	}
	return markers;
}

function renderRepository(
	name: string,
	status: GitRepositoryStatus,
	palette: StatuslinePalette,
	showSync = true,
): string {
	return (
		styled(palette.path, name) +
		styled(palette.dim, ":") +
		styled(palette.branch, status.branch) +
		renderGitMarkers(status, palette, showSync)
	);
}

function renderCacheCelebrationLine(
	summary: string,
	celebration: CacheCelebrationSnapshot,
	palette: StatuslinePalette = DEFAULT_PALETTE,
	style: string = DEFAULT_CELEBRATION_STYLE,
): string {
	const badge = renderCacheBadge(celebration.percent, celebration.frame, style, palette);
	return `${summary}${styled(palette.dim, " | ")}${badge}`;
}

function renderCheckMark(checks: PullRequestChecks | undefined, palette: StatuslinePalette): string {
	if (!checks) return "";
	const [mark, markColor] = {
		success: ["✓", palette.ok],
		failure: ["✗", palette.danger],
		pending: ["●", palette.caution],
	}[checks];
	return styled(markColor, mark);
}

function mergeCheckStates(
	a: PullRequestChecks | undefined,
	b: PullRequestChecks | undefined,
): PullRequestChecks | undefined {
	if (a === "failure" || b === "failure") return "failure";
	if (a === "pending" || b === "pending") return "pending";
	if (a === "success" || b === "success") return "success";
	return undefined;
}

function renderPullRequest(worktree: SessionWorktree, palette: StatuslinePalette, hyperlinks: boolean) {
	if (worktree.pr === undefined) return undefined;
	const state = worktree.prState?.toUpperCase();
	const color =
		state === "OPEN"
			? palette.ok
			: state === "MERGED"
				? palette.accent
				: state === "CLOSED"
					? palette.danger
					: palette.dim;
	const label = `#${worktree.pr}`;
	const linked = Boolean(hyperlinks && worktree.prUrl);
	const number = linked
		? hyperlink(styled(`${color}${UNDERLINE}`, label), worktree.prUrl!)
		: styled(color, label);
	const checks = state === "OPEN" ? worktree.prChecks : undefined;
	return { number, check: renderCheckMark(checks, palette), checks, linked };
}

function collapseStacks(worktrees: SessionWorktree[]): SessionWorktree[] {
	const collapsed: SessionWorktree[] = [];
	const seen = new Map<string, number>();
	for (const worktree of worktrees) {
		if (!worktree.stack) {
			collapsed.push(worktree);
			continue;
		}
		const stackId = `${worktree.commonDir ?? worktree.repo}\0${worktree.stack.key}`;
		const existingIndex = seen.get(stackId);
		if (existingIndex === undefined) {
			seen.set(stackId, collapsed.length);
			collapsed.push({ ...worktree, stack: { ...worktree.stack } });
			continue;
		}
		const target = collapsed[existingIndex]!;
		const targetStack = target.stack!;
		const checks = mergeCheckStates(targetStack.checks, worktree.stack.checks);
		target.dirty = target.dirty || worktree.dirty;
		if (targetStack.number === undefined && worktree.stack.number !== undefined) {
			targetStack.number = worktree.stack.number;
		}
		if (targetStack.url === undefined && worktree.stack.url !== undefined) {
			targetStack.url = worktree.stack.url;
		}
		targetStack.activeCount = Math.max(targetStack.activeCount, worktree.stack.activeCount);
		targetStack.totalCount = Math.max(targetStack.totalCount, worktree.stack.totalCount);
		if (checks !== undefined) targetStack.checks = checks;
	}
	return collapsed;
}

function repositoryLabels(worktrees: SessionWorktree[], settings: StatuslineSettings): Map<string, string> {
	const byAlias = new Map<string, Set<string>>();
	for (const worktree of worktrees) {
		const alias = repoAlias(worktree.repo, settings.repoAliases);
		const ids = byAlias.get(alias) ?? new Set<string>();
		ids.add(worktree.commonDir ?? worktree.repo);
		byAlias.set(alias, ids);
	}

	const labels = new Map<string, string>();
	for (const [alias, ids] of byAlias) {
		const keys = [...ids];
		if (keys.length === 1) {
			labels.set(keys[0], alias);
			continue;
		}
		// Use the shortest distinguishing suffix of the main checkout paths.
		const paths = keys.map((id) => id.replace(/\/\.git$/, "").split("/"));
		if (paths.every((path) => path.at(-1) === paths[0].at(-1))) {
			for (const path of paths) path[path.length - 1] = alias;
		}
		let depth = 0;
		let names: string[];
		do {
			depth++;
			names = paths.map((path) => path.slice(-depth).join("/"));
		} while (new Set(names).size < ids.size && paths.some((path) => path.length > depth));
		keys.forEach((id, i) => labels.set(id, names[i].replace(/[\x00-\x1f\x7f]/g, "?")));
	}
	return labels;
}

const BRANCH_PREFIX = /^(?:feature|feat|fix|bugfix|hotfix|chore|refactor|docs|test)\//;

interface RenderableWorktree {
	worktree: SessionWorktree;
	alias: string;
	pr?: ReturnType<typeof renderPullRequest>;
	checks?: PullRequestChecks;
	isPrOrStack: boolean;
	hasLink: boolean;
}

function renderStackLabel(
	worktree: SessionWorktree,
	palette: StatuslinePalette,
	hyperlinks: boolean,
): { text: string; linked: boolean } | undefined {
	const stack = worktree.stack;
	if (!stack || stack.number === undefined) return undefined;
	const label = `stack #${stack.number}`;
	const linked = Boolean(hyperlinks && stack.url);
	const text = linked ? hyperlink(styled(`${palette.ok}${UNDERLINE}`, label), stack.url!) : styled(palette.ok, label);
	return { text, linked };
}

function renderFullItem(item: RenderableWorktree, palette: StatuslinePalette, hyperlinks: boolean): string {
	const { worktree, alias, pr } = item;
	const stackLabel = renderStackLabel(worktree, palette, hyperlinks);
	if (stackLabel && worktree.stack) {
		let part = styled(palette.path, alias) + styled(palette.dim, ":") + stackLabel.text;
		if (worktree.dirty) part += styled(palette.warn, "*");
		if (worktree.stack.activeCount > 1) part += " " + styled(palette.dim, `(${worktree.stack.activeCount})`);
		const check = renderCheckMark(worktree.stack.checks, palette);
		if (check) part += " " + check;
		return part;
	}
	let part = renderRepository(alias, worktree, palette, true);
	if (worktree.stack) {
		const tag =
			worktree.stack.position !== undefined
				? `[${worktree.stack.position}/${worktree.stack.totalCount}]`
				: `(${worktree.stack.activeCount})`;
		part += " " + styled(palette.dim, tag);
	}
	if (pr) {
		part += " " + pr.number;
		const check = pr.check || renderCheckMark(worktree.stack?.checks, palette);
		if (check) part += " " + check;
	} else if (worktree.stack?.checks) {
		part += " " + renderCheckMark(worktree.stack.checks, palette);
	}
	return part;
}

function renderCompactItem(
	item: RenderableWorktree,
	palette: StatuslinePalette,
	hyperlinks: boolean,
	showSync: boolean,
): string {
	const { worktree, alias, pr } = item;
	const repoPrefix = styled(palette.path, alias) + styled(palette.dim, ":");
	const stackLabel = renderStackLabel(worktree, palette, hyperlinks);
	if (stackLabel && worktree.stack) {
		let part = repoPrefix + stackLabel.text;
		if (worktree.dirty) part += styled(palette.warn, "*");
		const check = renderCheckMark(worktree.stack.checks, palette);
		if (check) part += " " + check;
		return part;
	}
	if (pr) {
		let part = repoPrefix + pr.number + renderGitMarkers(worktree, palette, showSync);
		if (worktree.stack) {
			const tag =
				worktree.stack.position !== undefined
					? `[${worktree.stack.position}/${worktree.stack.totalCount}]`
					: `(${worktree.stack.activeCount})`;
			part += " " + styled(palette.dim, tag);
		}
		const check = pr.check || renderCheckMark(worktree.stack?.checks, palette);
		if (check) part += " " + check;
		return part;
	}
	const shortBranch = worktree.branch.replace(BRANCH_PREFIX, "");
	let part = repoPrefix + styled(palette.branch, shortBranch) + renderGitMarkers(worktree, palette, showSync);
	if (worktree.stack) {
		const tag =
			worktree.stack.position !== undefined
				? `[${worktree.stack.position}/${worktree.stack.totalCount}]`
				: `(${worktree.stack.activeCount})`;
		part += " " + styled(palette.dim, tag);
		const check = renderCheckMark(worktree.stack.checks, palette);
		if (check) part += " " + check;
	}
	return part;
}

function compactPriority(item: RenderableWorktree): number {
	if (item.checks === "failure") return 0;
	if (item.checks === "pending") return 1;
	if (item.isPrOrStack) return 2;
	return 3;
}

function renderTypedOverflow(omitted: readonly RenderableWorktree[], palette: StatuslinePalette): string {
	let failed = 0;
	let pending = 0;
	let passed = 0;
	let otherPrs = 0;
	let branches = 0;
	for (const item of omitted) {
		if (!item.isPrOrStack) {
			branches++;
			continue;
		}
		if (item.checks === "failure") failed++;
		else if (item.checks === "pending") pending++;
		else if (item.checks === "success") passed++;
		else otherPrs++;
	}
	const buckets: string[] = [];
	if (failed > 0) buckets.push(styled(palette.dim, `${failed} `) + styled(palette.danger, "✗"));
	if (pending > 0) buckets.push(styled(palette.dim, `${pending} `) + styled(palette.caution, "●"));
	if (passed > 0) buckets.push(styled(palette.dim, `${passed} `) + styled(palette.ok, "✓"));
	if (otherPrs > 0) buckets.push(styled(palette.dim, `${otherPrs} ${otherPrs === 1 ? "PR" : "PRs"}`));
	if (branches > 0) buckets.push(styled(palette.dim, `${branches} ${branches === 1 ? "branch" : "branches"}`));
	return styled(palette.dim, "+") + buckets.join(styled(palette.dim, " · "));
}

function renderWorktreeLine(
	worktrees: SessionWorktree[],
	settings: StatuslineSettings,
	palette: StatuslinePalette,
	hyperlinks: boolean,
	width: number,
): string {
	const prefix = styled(palette.dim, "⑂") + " ";
	const separator = styled(palette.dim, " | ");
	const normalized = collapseStacks(worktrees);
	const labels = repositoryLabels(normalized, settings);
	const items: RenderableWorktree[] = normalized.map((worktree) => {
		const pr = renderPullRequest(worktree, palette, hyperlinks);
		const stackLink = Boolean(hyperlinks && worktree.stack?.number !== undefined && worktree.stack.url);
		const checks = worktree.stack ? mergeCheckStates(worktree.stack.checks, pr?.checks) : pr?.checks;
		return {
			worktree,
			alias: labels.get(worktree.commonDir ?? worktree.repo)!,
			pr,
			checks,
			isPrOrStack: pr !== undefined || worktree.stack !== undefined,
			hasLink: Boolean(pr?.linked || stackLink),
		};
	});

	// Pass 1: full detail, identical to the classic layout when everything fits.
	const full = prefix + items.map((item) => renderFullItem(item, palette, hyperlinks)).join(separator);
	if (visibleWidth(full) <= width) return full;

	// Crowded passes prioritize failing and running PRs/stacks, then other PRs/stacks, then plain branches,
	// preserving recency order within each bucket.
	const prioritized = items
		.map((item, index) => ({ item, index, rank: compactPriority(item) }))
		.sort((a, b) => a.rank - b.rank || a.index - b.index)
		.map(({ item }) => item);

	// Pass 2: flat `repo:#PR` / `repo:stack #N` with normal spacing and sync counts.
	const compactWithSync =
		prefix + prioritized.map((item) => renderCompactItem(item, palette, hyperlinks, true)).join(separator);
	if (visibleWidth(compactWithSync) <= width) return compactWithSync;

	// Pass 3: drop ahead/behind sync counts before hiding any worktree.
	const compactParts = prioritized.map((item) => renderCompactItem(item, palette, hyperlinks, false));
	const compactNoSync = prefix + compactParts.join(separator);
	if (visibleWidth(compactNoSync) <= width) return compactNoSync;

	// Pass 4: drop whole items from the right, never splitting an OSC 8 link or PR number.
	if (compactParts.length === 1 && !prioritized[0]!.isPrOrStack) {
		return truncateToWidth(prefix + compactParts[0]!, width, "…");
	}
	const prefixWidth = visibleWidth(prefix);
	const separatorWidth = visibleWidth(separator);
	const partWidths = compactParts.map((part) => visibleWidth(part));

	const fitWithSuffix = (suffixFor: (omitted: readonly RenderableWorktree[]) => string): string | undefined => {
		let used = prefixWidth + partWidths.reduce((sum, size) => sum + size, 0);
		for (let keep = compactParts.length - 1; keep >= 0; keep--) {
			used -= partWidths[keep]!;
			const keptWidth = used + Math.max(0, keep - 1) * separatorWidth;
			const joiner = keep > 0 ? separator : "";
			const suffix = suffixFor(prioritized.slice(keep));
			if (keptWidth + visibleWidth(joiner) + visibleWidth(suffix) <= width) {
				return prefix + compactParts.slice(0, keep).join(separator) + joiner + suffix;
			}
		}
		return undefined;
	};

	const typed = fitWithSuffix((omitted) => renderTypedOverflow(omitted, palette));
	if (typed !== undefined) return typed;
	const fallback = fitWithSuffix((omitted) => styled(palette.dim, `+${omitted.length} more`));
	if (fallback !== undefined) return fallback;
	return truncateToWidth(styled(palette.dim, "+" + prioritized.length), width, "…");
}

/** Home-independent defaults; only `worktreeRoot` varies by host and rendering never reads it. */
const RENDER_DEFAULTS = defaultSettings("");

export function renderStatusline(
	data: StatuslineData,
	width: number,
	settings: StatuslineSettings = RENDER_DEFAULTS,
): string[] {
	const palette = resolvePalette(settings.theme);
	const separator = styled(palette.dim, " | ");
	const used =
		data.contextTokens === null
			? styled(palette.dim, "?")
			: styled(
					contextColor(data.contextTokens, data.contextWindow, palette),
					formatTokenCount(data.contextTokens),
				);
	const usageSegment = settings.showUsage && data.usage ? renderUsageSegment(data.usage, palette) : undefined;
	// Custom items own their own colours, so they are passed through unstyled;
	// they sit after the usage meters, which is where the built-in segments stop
	// and anything the user added begins.
	const customSegments = settings.showCustomItems ? (data.customValues ?? []).filter((value) => value.length > 0) : [];
	const modelBadge =
		data.serviceTier === "ultrafast"
			? ` ${styled(palette.caution, "⚡⚡⚡")}`
			: data.serviceTier === "fast"
				? ` ${styled(palette.caution, "⚡")}`
				: "";
	const segments = [
		settings.showModel ? `${styled(palette.model, data.model)}${modelBadge}` : undefined,
		// A non-reasoning model has no level to show, so the segment goes with it.
		// "off" on a reasoning model is a real state and reads as pi's own footer
		// spells it, because a bare "off" between two ids means nothing.
		settings.showThinking && data.thinkingLevel
			? styled(palette.thinking, data.thinkingLevel === "off" ? "thinking off" : data.thinkingLevel)
			: undefined,
		// No provider is a missing segment, not a placeholder: the model id already
		// says "no-model" in that state, and a second one would only add noise.
		settings.showProvider && data.provider ? styled(palette.provider, data.provider) : undefined,
		settings.showDirectory
			? data.cwdGit
				? renderRepository(data.cwd, data.cwdGit, palette)
				: styled(palette.branch, data.cwd)
			: undefined,
		settings.showContext
			? `${used}${styled(palette.dim, "/")}${styled(palette.text, formatTokenCount(data.contextWindow))}`
			: undefined,
		usageSegment,
		...customSegments,
	].filter((segment): segment is string => segment !== undefined);

	const showWorktreeLine = settings.showWorktrees && data.worktrees.length > 0;
	const lineCount = (segments.length > 0 ? 1 : 0) + (showWorktreeLine ? 1 : 0) + (settings.showSessionId ? 1 : 0);
	// A footer that renders nothing would collapse the block; keep one stable row.
	if (lineCount === 0) return [""];
	if (width <= 0) return Array.from({ length: lineCount }, () => "");

	const lines: string[] = [];
	if (segments.length > 0) {
		const summary = segments.join(separator);
		// A badge-only first line is separator soup, so the celebration needs a summary.
		const celebration = settings.showCacheCelebration ? data.cacheCelebration : undefined;
		lines.push(
			truncateToWidth(
				celebration
					? renderCacheCelebrationLine(summary, celebration, palette, settings.cacheCelebrationStyle)
					: summary,
				width,
			),
		);
	}
	if (showWorktreeLine) {
		lines.push(renderWorktreeLine(data.worktrees, settings, palette, data.hyperlinks ?? false, width));
	}
	if (settings.showSessionId) lines.push(truncateToWidth(styled(palette.dim, data.sessionId), width));
	return lines;
}

export default function statuslineExtension(pi: ExtensionAPI): void {
	let requestRender: (() => void) | undefined;
	const celebrationPreview = new CelebrationPreview(() => requestRender?.());
	const fullRedraw = new FullRedrawScheduler();
	const cacheCelebration = new CacheCelebrationController(() => requestRender?.());
	let tracker: SessionWorktreeTracker | undefined;
	const usageTracker = new UsageTracker({ onChange: () => requestRender?.() });
	// One request event is answered by every provider at once, so `onRegister`
	// fires once per item while the work it guards — sizing the timer, refreshing,
	// redrawing — is per-tracker. Coalescing to a single microtask makes N
	// providers cost one restart and one render instead of N, and the registrations
	// are all in place by the time it runs, so the timer is sized once from the
	// complete set rather than N times from a growing one.
	let registrationSettlePending = false;
	const customItems = new CustomItemsTracker({
		onChange: () => requestRender?.(),
		// A registration can arrive at any point in the session, including after
		// the timer was sized from the items that existed without it.
		onRegister: () => {
			if (registrationSettlePending) return;
			registrationSettlePending = true;
			queueMicrotask(() => {
				registrationSettlePending = false;
				if (settings.showCustomItems) {
					// restartTimer alone is a no-op when no item had asked for a timer
					// yet, which is exactly the case a late registration creates; start
					// covers that branch and is idempotent when the timer is already up.
					customItems.restartTimer();
					customItems.start();
					customItems.refresh();
				}
				requestRender?.();
			});
		},
	});
	let cwdGit: GitRepositoryStatus | null = null;
	let cwdStatusAbort: AbortController | undefined;
	let cwdStatusInFlight: Promise<void> | undefined;
	const home = homedir();
	const settingsStore = new SettingsStore({ home });
	let settings = settingsStore.get();

	const runInBackground = (operation: Promise<void>): void => {
		operation.catch(() => {
			// Statusline enrichment is best-effort and must never interrupt the agent.
		});
	};

	/**
	 * Ask every other extension for the items it wants on the statusline.
	 *
	 * Sent at session start rather than from this factory, because extensions
	 * load in sequence: a factory-time emit would only ever reach providers that
	 * happen to be configured *before* this package. By session start they have
	 * all run, and the event fires again whenever `/statusline` opens so that a
	 * provider which starts listening mid-session is still picked up.
	 *
	 * Interactive only. Custom items exist to fill footer segments, and a print
	 * or RPC run has no footer, so asking would buy nothing and cost providers a
	 * poll loop against a payload this extension never installs.
	 */
	const requestCustomItems = (): void => {
		const request: CustomItemsRequest = {
			register: (registration: CustomItemRegistration) => customItems.register(registration),
		};
		pi.events?.emit(CUSTOM_ITEMS_REQUEST_EVENT, request);
	};

	const refreshCwdStatus = (ctx: ExtensionContext): Promise<void> => {
		if (!cwdStatusAbort) return Promise.resolve();
		if (cwdStatusInFlight) return cwdStatusInFlight.then(() => refreshCwdStatus(ctx));
		const controller = cwdStatusAbort;
		const refresh = (async () => {
			const next = (await readGitStatus(
				(command, args, options) => pi.exec(command, args, options),
				ctx.cwd,
				controller.signal,
			)) ?? null;
			if (controller.signal.aborted || cwdStatusAbort !== controller) return;
			if (
				cwdGit?.branch === next?.branch &&
				cwdGit?.dirty === next?.dirty &&
				cwdGit?.ahead === next?.ahead &&
				cwdGit?.behind === next?.behind
			) {
				return;
			}
			cwdGit = next;
			requestRender?.();
		})().finally(() => {
			if (cwdStatusInFlight === refresh) cwdStatusInFlight = undefined;
		});
		cwdStatusInFlight = refresh;
		return refresh;
	};

	/**
	 * The JSON handed to every custom command on stdin.
	 *
	 * Field names follow Claude Code's statusline payload where the two agents
	 * describe the same thing, so a script written for it needs no rewrite. The
	 * exception is deliberate: pi's meters are *remaining* headroom, the inverse
	 * of Claude Code's `rate_limits.*.used_percentage`, so those fields live
	 * under `usage_remaining` where a ported script cannot read them by accident.
	 */
	const customPayload = (ctx: ExtensionContext): Record<string, unknown> => {
		const context = ctx.getContextUsage();
		const window = context?.contextWindow ?? ctx.model?.contextWindow ?? 0;
		const tokens = context?.tokens ?? null;
		const usage = usageTracker.snapshot();
		return {
			version: 1,
			session_id: ctx.sessionManager.getSessionId(),
			cwd: ctx.cwd,
			model: { id: ctx.model?.id ?? null, provider: ctx.model?.provider ?? null },
			git: cwdGit
				? { branch: cwdGit.branch, dirty: cwdGit.dirty, ahead: cwdGit.ahead, behind: cwdGit.behind }
				: null,
			context_window: {
				used_tokens: tokens,
				context_window_size: window,
				used_percentage: tokens !== null && window > 0 ? Math.round((tokens * 100) / window) : null,
			},
			usage_remaining: {
				claude: usage.claude
					? {
							five_hour: usage.claude.fiveHour ?? null,
							seven_day: usage.claude.sevenDay ?? null,
							scoped_weekly: usage.claude.scopedWeekly ?? null,
						}
					: null,
				codex: usage.codex
					? { five_hour: usage.codex.fiveHour ?? null, weekly: usage.codex.weekly ?? null }
					: null,
			},
		};
	};

	const resetTracker = (ctx: ExtensionContext): void => {
		resetWorktrees(ctx);
		cwdStatusAbort?.abort();
		cwdGit = null;
		cwdStatusAbort = new AbortController();
		cwdStatusInFlight = undefined;
		runInBackground(refreshCwdStatus(ctx));
		if (settings.showUsage) {
			usageTracker.setActiveProvider(ctx.model?.provider);
			runInBackground(usageTracker.refresh());
		}
		customItems.setContext({ cwd: ctx.cwd });
		customItems.setPayloadFactory(() => customPayload(ctx));
		if (settings.showCustomItems) customItems.refresh();
	};

	const resetWorktrees = (ctx: ExtensionContext): void => {
		tracker?.dispose();
		tracker = undefined;
		// A hidden worktree line must not pay for git/gh polling.
		if (!settings.showWorktrees) return;
		const exec: ExtensionAPI["exec"] = (command, args, options) => pi.exec(command, args, options);
		const next = new SessionWorktreeTracker({
			exec,
			worktreeRoot: settings.worktreeRoot,
			home,
			onChange: () => requestRender?.(),
			// Only the TUI polls on a timer; elsewhere a stream would hold a connection nothing reads.
			...(settings.prEventStreams && ctx.mode === "tui"
				? { eventStreams: (options) => new PullRequestEventStreams({ exec, ...options }) }
				: {}),
		});
		tracker = next;
		if (ctx.mode === "tui") next.start();
		const entries = ctx.sessionManager.getBranch();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type !== "custom" || entry.customType !== WORKTREES_CLEARED) continue;
			runInBackground(next.seedFromEntries(entries.slice(i + 1), ctx.cwd, { cleared: true }));
			return;
		}
		runInBackground(next.seedFromEntries(entries, ctx.cwd));
	};

	/** Adopt a new settings snapshot: apply it live, then persist in the background. */
	const applySettings = (ctx: ExtensionContext, next: StatuslineSettings, persist = true): void => {
		const previous = settings;
		settings = next;
		settingsStore.set(next);

		// Items are adopted before the visibility check so a disabled segment
		// still shows current config in the submenu; nothing runs while it is off.
		customItems.setItems(next.customItems);
		if (next.showCustomItems) {
			customItems.restartTimer();
			customItems.start();
			customItems.refresh();
		} else if (previous.showCustomItems) {
			// A hidden segment must not keep spawning commands, matching usage above.
			customItems.stop();
		}

		if (!next.showWorktrees) {
			tracker?.dispose();
			tracker = undefined;
		} else if (
			!previous.showWorktrees ||
			!tracker ||
			previous.worktreeRoot !== next.worktreeRoot ||
			previous.prEventStreams !== next.prEventStreams
		) {
			resetTracker(ctx);
		}
		if (next.showUsage && !previous.showUsage) {
			runInBackground(usageTracker.refresh());
			usageTracker.start();
		} else if (!next.showUsage && previous.showUsage) {
			// A hidden meter must not keep polling, matching the worktree line above.
			usageTracker.stop();
		}
		if (!next.showCacheCelebration) cacheCelebration.dispose();
		// Dropping a row leaves a stale one behind in fullscreen mode.
		if (previous.showSessionId !== next.showSessionId || previous.showWorktrees !== next.showWorktrees) {
			fullRedraw.request();
		}
		requestRender?.();

		if (!persist) return;
		const changed = changedSettingKeys(previous, next);
		if (changed.length === 0) return;
		settingsStore.save(next, changed).catch((error: unknown) => {
			ctx.ui.notify(
				`Could not save statusline settings: ${error instanceof Error ? error.message : String(error)}`,
				"warning",
			);
		});
	};

	pi.registerCommand("statusline", {
		description: "Configure the statusline or clear tracked worktrees",
		getArgumentCompletions: (prefix) => {
			if (prefix === "clear" || !"clear".startsWith(prefix)) return null;
			return [{ value: "clear", label: "clear", description: "Clear this session's worktree and PR line" }];
		},
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/statusline requires interactive TUI mode", "warning");
				return;
			}

			if (args.trim() === "clear") {
				pi.appendEntry(WORKTREES_CLEARED);
				resetWorktrees(ctx);
				fullRedraw.request();
				requestRender?.();
				ctx.ui.notify("Cleared tracked worktrees and PRs for this session.", "info");
				return;
			}

			// Settings load once per session; refresh before editing so the menu
			// starts from what is on disk rather than a snapshot that may be hours
			// old and missing another session's changes.
			applySettings(ctx, await settingsStore.load(), false);
			// Same reason the file is re-read: the menu should show what is true now,
			// including an item from a provider that loaded after the session began.
			requestCustomItems();

			await ctx.ui.custom<void>((tui, _theme, _keybindings, done) => {
				const tracked = trackSelectedLabel(getSettingsListTheme());
				const settingsTheme = tracked.theme;
				const submenuHost = {
					getSettings: () => settings,
					customItemStates: () => customItems.states(),
					// The contract reaches the agent as a user message, sent when the
					// menu asks for it. This is the whole reason there is no skill: the
					// text costs nothing until someone wants an item, and a message from
					// the menu is discoverable exactly where the feature is.
					requestCustomItem: (request: string) => {
						const prompt = buildCustomItemSetupPrompt(collapseHome(settingsStore.getPath(), home), request);
						if (ctx.isIdle()) pi.sendUserMessage(prompt);
						else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
					},
					commit: (next: StatuslineSettings) => applySettings(ctx, next),
					notify: (message: string) => ctx.ui.notify(message, "warning"),
					requestRender: () => tui.requestRender(),
					settingsTheme,
					selectTheme: getSelectListTheme(),
					home,
				};
				const list = new SettingsList(
					buildSettingItems(
						settings,
						{
							worktreeRoot: createWorktreeRootSubmenu(submenuHost),
							repoAliases: createAliasSubmenu(submenuHost),
							customItems: createCustomItemsSubmenu(submenuHost),
						},
						home,
						customItems.states(),
					),
					10,
					settingsTheme,
					(id, value) => {
						const change = applySettingChange(settings, id, value, home);
						if (change.kind === "error") ctx.ui.notify(change.message, "warning");
						else if (change.kind === "settings") applySettings(ctx, change.settings);
						tui.requestRender();
					},
					() => done(undefined),
					{ enableSearch: true },
				);

				// The preview animates the real footer, so it only needs to wrap the
				// list's render to learn which row currently has focus.
				return {
					dispose(): void {
						// Clear the fake badge from the footer the menu was drawn over.
						celebrationPreview.dispose();
						requestRender?.();
					},
					invalidate(): void {
						list.invalidate();
					},
					handleInput(data: string): void {
						list.handleInput(data);
					},
					render(width: number): readonly string[] {
						tracked.begin();
						const lines = list.render(width);
						celebrationPreview.setActive(tracked.selected() === CACHE_CELEBRATION_LABEL);
						return lines;
					},
				};
			});
		},
	});

	pi.on("session_start", (_event, ctx) => {
		cacheCelebration.dispose();
		if (ctx.mode !== "tui") return;

		// setFooter is synchronous, so the first frames render with defaults.
		runInBackground(settingsStore.load().then((loaded) => applySettings(ctx, loaded, false)));

		ctx.ui.setFooter((tui, _theme, footerData) => {
			requestRender = () => tui.requestRender();
			// Fullscreen mode never repaints unchanged rows; the session id line is
			// static, so it needs repairs after Pi's frames to shed stale cells.
			fullRedraw.attach(tui);
			// The meters are wall-clock quantities, not per-turn ones: an idle session
			// still needs them to move, and a sibling process's poll is worth adopting
			// before the next turn ends.
			if (settings.showUsage) usageTracker.start();
			if (settings.showCustomItems) customItems.start();
			const stopBranchUpdates = footerData.onBranchChange(() => {
				runInBackground(refreshCwdStatus(ctx));
				tui.requestRender();
			});

			return {
				dispose(): void {
					stopBranchUpdates();
					cacheCelebration.dispose();
					celebrationPreview.dispose();
					fullRedraw.detach();
					usageTracker.stop();
					customItems.dispose();
					requestRender = undefined;
				},
				invalidate(): void {},
				render(width: number): string[] {
					const usage = ctx.getContextUsage();
					const cwd = basename(ctx.cwd) || ctx.cwd;
					const model = ctx.model?.id.split("/").pop() || "no-model";
					// ctx.thinkingLevel is a live getter on the session; the pi accessor is
					// the same value for hosts whose context does not expose it.
					const thinkingLevel = ctx.model?.reasoning ? (ctx.thinkingLevel ?? pi.getThinkingLevel()) : undefined;
					// Commands size themselves with COLUMNS, so the tracker needs the
					// width the footer is actually being drawn at.
					customItems.setContext({ columns: width });

					return fullRedraw.decorate(
						renderStatusline(
							{
								model,
								serviceTier: resolveServiceTierStatus(footerData.getExtensionStatuses()),
								thinkingLevel,
								provider: ctx.model?.provider,
								cwd,
								cwdGit,
								contextTokens: usage?.tokens ?? null,
								contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow ?? 0,
								worktrees: tracker?.getWorktrees() ?? [],
								sessionId: ctx.sessionManager.getSessionId(),
								cacheCelebration: celebrationPreview.snapshot() ?? cacheCelebration.snapshot(),
								usage: usageTracker.snapshot(),
								customValues: customItems.values(),
								hyperlinks: getCapabilities().hyperlinks,
							},
							width,
							settings,
						),
					);
				},
			};
		});

		resetTracker(ctx);
		// Last, so a provider that registers synchronously runs against the payload
		// factory resetTracker just installed rather than an empty one.
		requestCustomItems();
	});

	pi.on("tool_call", (event) => {
		if (tracker) runInBackground(tracker.observeToolInput(event.toolName, event.input));
	});
	// After the command has run, so a merge or rerun is on GitHub before the re-check.
	pi.on("tool_result", (event) => {
		tracker?.observeToolResult(event.toolName, event.input);
	});
	pi.on("turn_end", (event, ctx) => {
		if (requestRender && settings.showCacheCelebration) {
			triggerCacheCelebrationForMessage(event.message, cacheCelebration);
		}
		fullRedraw.request();
		requestRender?.();
		runInBackground(refreshCwdStatus(ctx));
		if (tracker) runInBackground(tracker.refresh());
		if (settings.showUsage) {
			usageTracker.setActiveProvider(ctx.model?.provider);
			runInBackground(usageTracker.refresh());
		}
		// Turn end is the event-driven trigger, mirroring how Claude Code re-runs a
		// statusline command when a new assistant message arrives.
		if (settings.showCustomItems) customItems.refresh();
	});
	// The meters follow the main model's account, so a switch between two logins
	// of the same provider family has to re-point the tracker before it repaints.
	pi.on("model_select", (event) => {
		if (settings.showUsage) {
			usageTracker.setActiveProvider(event.model.provider);
			runInBackground(usageTracker.refresh());
		}
		requestRender?.();
	});
	// The cycle keybinding (Shift+Tab by default) changes the level without a
	// turn or a model change, so nothing else would repaint the segment.
	pi.on("thinking_level_select", () => requestRender?.());
	pi.on("session_tree", (_event, ctx) => resetTracker(ctx));
	pi.on("session_shutdown", () => {
		cacheCelebration.dispose();
		fullRedraw.detach();
		usageTracker.stop();
		customItems.dispose();
		tracker?.dispose();
		tracker = undefined;
		cwdStatusAbort?.abort();
		cwdStatusAbort = undefined;
		cwdStatusInFlight = undefined;
		cwdGit = null;
	});
}
