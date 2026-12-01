import { homedir } from "node:os";
import {
	type Component,
	Input,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	type SettingItem,
	type SettingsListTheme,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { type BooleanSettingKey, collapseHome, resolveWorktreeRoot, type StatuslineSettings } from "./settings.ts";
import { type CustomItem, type CustomItemState, DEFAULT_TIMEOUT_MS } from "./custom.ts";
import { CELEBRATION_STYLE_NAMES, isCelebrationStyleName } from "./celebration-styles.ts";
import { isThemeName, THEME_NAMES } from "./themes.ts";

export const THEME_ID = "theme";
export const CACHE_CELEBRATION_ID = "showCacheCelebration";
export const WORKTREE_ROOT_ID = "worktreeRoot";
export const REPO_ALIASES_ID = "repoAliases";
export const CUSTOM_ITEMS_ID = "customItems";
export const ADD_ALIAS_VALUE = "\u0000add";
export const ADD_CUSTOM_ITEM_VALUE = "\u0000add-item";

export const ON = "on";
export const OFF = "off";
const TOGGLE_VALUES = [ON, OFF];

interface BooleanRow {
	id: BooleanSettingKey;
	label: string;
	description: string;
}

/** Toggle rows, in statusline render order. */
export const BOOLEAN_ROWS: readonly BooleanRow[] = [
	{ id: "showModel", label: "Model", description: "Show the active model id." },
	{ id: "showThinking", label: "Thinking level", description: "Show the thinking level of the active model." },
	{ id: "showProvider", label: "Provider", description: "Show the provider of the active model." },
	{ id: "showDirectory", label: "Directory & git", description: "Show the working directory and its git branch." },
	{ id: "showContext", label: "Context", description: "Show context tokens used against the window." },
	{ id: "showUsage", label: "Subscription usage", description: "Show Claude/Codex remaining-headroom meters." },
	{ id: "showCustomItems", label: "Custom items", description: "Run your configured commands and show their output." },
	{ id: "showWorktrees", label: "Worktree line", description: "Show touched worktrees and their pull requests." },
	{
		id: "prEventStreams",
		label: "PR event streams",
		description: "Follow open PRs over GitHub Event Streams instead of polling, when your account has preview access.",
	},
	{ id: "showSessionId", label: "Session ID line", description: "Show the full Pi session id on its own line." },
];

/** Label of the celebration row, used to drive the settings-menu preview loop. */
export const CACHE_CELEBRATION_LABEL = "Cache celebration";

/** The celebration row folds "off" into the style list, so it is one row, not two. */
export function celebrationValue(settings: StatuslineSettings): string {
	return settings.showCacheCelebration ? settings.cacheCelebrationStyle : OFF;
}

export function toggleValue(enabled: boolean): string {
	return enabled ? ON : OFF;
}

export function aliasSummary(settings: StatuslineSettings): string {
	const count = Object.keys(settings.repoAliases).length;
	return `${count} alias${count === 1 ? "" : "es"}`;
}

/**
 * Row value for the custom-items submenu: how many items are switched on.
 *
 * Counted from the tracker's states, not from the settings file: an item an
 * extension provides is as real as one the file names, and it may have no entry
 * of its own until somebody toggles it.
 */
export function customItemsSummary(states: readonly CustomItemState[]): string {
	const total = states.length;
	if (total === 0) return "none configured";
	return `${states.filter((state) => state.enabled).length}/${total} on`;
}

/**
 * Rows in the custom-items submenu: each item, what it shows and why, then the
 * one action that creates an item. Adding hands the job to the agent rather
 * than opening a form: a statusline command is a script plus a JSON entry plus
 * a test run, which is a conversation, not a field.
 */
export function customItemRows(states: readonly CustomItemState[] = []): SelectItem[] {
	return [
		...customItemStateRows(states),
		{
			value: ADD_CUSTOM_ITEM_VALUE,
			label: "Add custom item…",
			description: "Ask the agent to write one; it gets the contract and the settings path.",
		},
	];
}

function customItemStateRows(states: readonly CustomItemState[]): SelectItem[] {
	return states.map((state) => {
		// A broken or unbound entry reads as "disabled" unless its reason wins
		// here: it is off *because* of that, and "disabled" would suggest the user
		// chose it. A run failure is the other way round — an item switched off is
		// off first, and whatever its last run said is history.
		const detail = state.configError === true
			? (state.error as string)
			: !state.enabled
				? "disabled"
				: state.error !== undefined
				? state.error
				: state.running && state.value === undefined
					? "running…"
					: state.value !== undefined && state.value.length > 0
						? state.value
						: state.value !== undefined
							? "empty output"
							: "no value yet";
		return {
			value: state.id,
			// The tag says where the value comes from, which is the one thing a row
			// cannot otherwise show: an extension item has no command to point at.
			label: `${toggleValue(state.enabled)}  ${state.id}${state.kind === "extension" ? "  (extension)" : ""}`,
			description: detail,
		};
	});
}

export interface SettingSubmenus {
	worktreeRoot?: SettingItem["submenu"];
	repoAliases?: SettingItem["submenu"];
	customItems?: SettingItem["submenu"];
}

/** Build the `/statusline` rows for a settings snapshot. */
export function buildSettingItems(
	settings: StatuslineSettings,
	submenus: SettingSubmenus = {},
	home: string = homedir(),
	customStates: readonly CustomItemState[] = [],
): SettingItem[] {
	const items: SettingItem[] = [
		{
			id: THEME_ID,
			label: "Theme",
			description: "Colour palette for every statusline element.",
			currentValue: settings.theme,
			values: [...THEME_NAMES],
		},
	];

	// Rows follow the order their elements render in, so the celebration sits
	// after the usage meters it is appended to on line 1.
	for (const row of BOOLEAN_ROWS) {
		// A toggle for a segment with nothing in it is a row that does nothing;
		// the list row below is where an item gets created, and the toggle
		// appears once there is something to switch off — including something an
		// extension provided, which never appears in the settings file.
		if (row.id === "showCustomItems" && customStates.length === 0) continue;
		items.push({
			id: row.id,
			label: row.label,
			description: row.description,
			currentValue: toggleValue(settings[row.id]),
			values: TOGGLE_VALUES,
		});
		if (row.id === "showUsage") {
			items.push({
				id: CACHE_CELEBRATION_ID,
				label: CACHE_CELEBRATION_LABEL,
				description: "Badge animation after an exceptional prompt-cache hit; previews in the statusline below.",
				currentValue: celebrationValue(settings),
				values: [OFF, ...CELEBRATION_STYLE_NAMES],
			});
		}
	}

	items.push({
		id: WORKTREE_ROOT_ID,
		label: "Worktree root",
		description: "Directory whose children are tracked as session worktrees.",
		currentValue: collapseHome(settings.worktreeRoot, home),
		...(submenus.worktreeRoot ? { submenu: submenus.worktreeRoot } : {}),
	});
	items.push({
		id: REPO_ALIASES_ID,
		label: "Repo aliases",
		description: "Short display names for repositories on the worktree line.",
		currentValue: aliasSummary(settings),
		...(submenus.repoAliases ? { submenu: submenus.repoAliases } : {}),
	});
	items.push({
		id: CUSTOM_ITEMS_ID,
		label: "Custom item list",
		description: "Enable or disable items, your own and extensions'; edit commands in statusline-settings.json.",
		currentValue: customItemsSummary(customStates),
		...(submenus.customItems ? { submenu: submenus.customItems } : {}),
	});

	return items;
}

export type SettingChange =
	| { kind: "settings"; settings: StatuslineSettings }
	| { kind: "error"; message: string }
	| { kind: "ignored" };

/** Map one row's new display value onto the settings object. */
export function applySettingChange(
	settings: StatuslineSettings,
	id: string,
	value: string,
	home: string = homedir(),
): SettingChange {
	if (BOOLEAN_ROWS.some((row) => row.id === id)) {
		if (value !== ON && value !== OFF) return { kind: "error", message: `Unknown value for ${id}: ${value}` };
		return { kind: "settings", settings: { ...settings, [id]: value === ON } };
	}
	if (id === CACHE_CELEBRATION_ID) {
		if (value === OFF) {
			return settings.showCacheCelebration
				? { kind: "settings", settings: { ...settings, showCacheCelebration: false } }
				: { kind: "ignored" };
		}
		if (!isCelebrationStyleName(value)) {
			return { kind: "error", message: `Unknown cache celebration style: ${value}` };
		}
		if (settings.showCacheCelebration && settings.cacheCelebrationStyle === value) return { kind: "ignored" };
		return {
			kind: "settings",
			settings: { ...settings, showCacheCelebration: true, cacheCelebrationStyle: value },
		};
	}
	if (id === THEME_ID) {
		if (!isThemeName(value)) return { kind: "error", message: `Unknown statusline theme: ${value}` };
		if (value === settings.theme) return { kind: "ignored" };
		return { kind: "settings", settings: { ...settings, theme: value } };
	}
	if (id === WORKTREE_ROOT_ID) {
		const resolved = resolveWorktreeRoot(value, home);
		if (!resolved.path) return { kind: "error", message: resolved.error ?? "Invalid worktree root" };
		if (resolved.path === settings.worktreeRoot) return { kind: "ignored" };
		return { kind: "settings", settings: { ...settings, worktreeRoot: resolved.path } };
	}
	// Alias edits are committed by the submenu itself; its done() value is display text.
	return { kind: "ignored" };
}

/** Parse an `repo=alias` (or `repo → alias`) submenu line. */
export function parseAliasEntry(input: string): { repo: string; alias: string } | undefined {
	const [rawRepo, ...rest] = input.split(/=|→/);
	const repo = rawRepo?.trim() ?? "";
	const alias = rest.join("=").trim();
	if (repo.length === 0 || alias.length === 0) return undefined;
	return { repo, alias };
}

export function aliasItems(settings: StatuslineSettings): SelectItem[] {
	const items: SelectItem[] = Object.entries(settings.repoAliases)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([repo, alias]) => ({ value: repo, label: `${repo} → ${alias}`, description: "Enter to edit · d to delete" }));
	items.push({ value: ADD_ALIAS_VALUE, label: "Add alias…", description: "Enter a new repo=alias pair" });
	return items;
}

export interface SubmenuHost {
	/** Read the live settings; the menu edits a single shared snapshot. */
	getSettings(): StatuslineSettings;
	/** Live per-item run state, for the custom-items submenu. */
	customItemStates?(): CustomItemState[];
	/**
	 * Hand "add an item" to the agent with the user's one-line description of
	 * what it should show. Closes the menu; absent when no agent can be reached.
	 */
	requestCustomItem?(request: string): void;
	/** Commit an edit: persists, applies live, and repaints. */
	commit(settings: StatuslineSettings): void;
	notify(message: string): void;
	requestRender(): void;
	settingsTheme: SettingsListTheme;
	selectTheme: SelectListTheme;
	home?: string;
}

/** Single-line text prompt used by both submenus. */
class PromptComponent implements Component {
	private readonly input = new Input();

	constructor(
		private readonly title: string,
		initialValue: string,
		private readonly hint: (text: string) => string,
		onSubmit: (value: string) => void,
		onCancel: () => void,
	) {
		this.input.setValue(initialValue);
		this.input.focused = true;
		this.input.onSubmit = onSubmit;
		this.input.onEscape = onCancel;
	}

	invalidate(): void {
		this.input.invalidate();
	}

	render(width: number): string[] {
		return [
			truncateToWidth(this.hint(`  ${this.title}`), width),
			"",
			...this.input.render(width),
			"",
			truncateToWidth(this.hint("  Enter to save · Esc to cancel"), width),
		];
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
	}
}

export function createWorktreeRootSubmenu(host: SubmenuHost): NonNullable<SettingItem["submenu"]> {
	const home = host.home ?? homedir();
	return (currentValue, done) =>
		new PromptComponent(
			"Worktree root directory",
			currentValue,
			host.settingsTheme.hint,
			(value) => {
				const resolved = resolveWorktreeRoot(value, home);
				if (!resolved.path) {
					host.notify(resolved.error ?? "Invalid worktree root");
					done(undefined);
					return;
				}
				host.commit({ ...host.getSettings(), worktreeRoot: resolved.path });
				done(collapseHome(resolved.path, home));
			},
			() => done(undefined),
		);
}

/** Alias list submenu: edit, add, delete, toggle the prefix rule, load the preset. */
class AliasSubmenu implements Component {
	private list: SelectList;
	private prompt: PromptComponent | undefined;

	constructor(
		private readonly host: SubmenuHost,
		private readonly done: (value?: string) => void,
	) {
		this.list = this.buildList();
	}

	private buildList(selectedIndex = 0): SelectList {
		const list = new SelectList(aliasItems(this.host.getSettings()), 10, this.host.selectTheme);
		list.setSelectedIndex(selectedIndex);
		list.onCancel = () => this.done(aliasSummary(this.host.getSettings()));
		list.onSelect = (item) => this.activate(item);
		return list;
	}

	private rebuild(selectedIndex: number): void {
		this.list = this.buildList(selectedIndex);
		this.host.requestRender();
	}

	private activate(item: SelectItem): void {
		const settings = this.host.getSettings();
		const editing = item.value === ADD_ALIAS_VALUE ? "" : `${item.value}=${settings.repoAliases[item.value] ?? ""}`;
		this.prompt = new PromptComponent(
			item.value === ADD_ALIAS_VALUE ? "New alias (repo=alias)" : "Edit alias (repo=alias)",
			editing,
			this.host.settingsTheme.hint,
			(value) => this.submitAlias(item.value, value),
			() => {
				this.prompt = undefined;
				this.host.requestRender();
			},
		);
		this.host.requestRender();
	}

	private submitAlias(originalRepo: string, value: string): void {
		this.prompt = undefined;
		const parsed = parseAliasEntry(value);
		if (!parsed) {
			this.host.notify("Enter an alias as repo=alias");
			this.host.requestRender();
			return;
		}
		const settings = this.host.getSettings();
		const aliases = { ...settings.repoAliases };
		if (originalRepo !== ADD_ALIAS_VALUE && originalRepo !== parsed.repo) delete aliases[originalRepo];
		aliases[parsed.repo] = parsed.alias;
		this.host.commit({ ...settings, repoAliases: aliases });
		this.rebuild(aliasItems(this.host.getSettings()).findIndex((row) => row.value === parsed.repo));
	}

	private deleteSelected(): void {
		const selected = this.list.getSelectedItem();
		if (!selected || selected.value.startsWith("\u0000")) return;
		const settings = this.host.getSettings();
		const aliases = { ...settings.repoAliases };
		delete aliases[selected.value];
		this.host.commit({ ...settings, repoAliases: aliases });
		this.rebuild(0);
	}

	invalidate(): void {
		this.prompt?.invalidate();
		this.list.invalidate();
	}

	render(width: number): string[] {
		if (this.prompt) return this.prompt.render(width);
		return [
			truncateToWidth(this.host.settingsTheme.hint("  Repo aliases"), width),
			"",
			...this.list.render(width),
			"",
			truncateToWidth(this.host.settingsTheme.hint("  Enter to edit · d to delete · Esc to go back"), width),
		];
	}

	handleInput(data: string): void {
		if (this.prompt) {
			this.prompt.handleInput(data);
			return;
		}
		if (data === "d") {
			this.deleteSelected();
			return;
		}
		this.list.handleInput(data);
	}
}

export function createAliasSubmenu(host: SubmenuHost): NonNullable<SettingItem["submenu"]> {
	return (_currentValue, done) => new AliasSubmenu(host, done);
}

/**
 * Custom item list: enable/disable each item and read why it is not showing.
 *
 * Commands are edited in the settings file, not here. A statusline command is a
 * shell line with quoting and pipes in it, which a single-line TUI prompt edits
 * badly, and keeping the field out of the menu means a toggle writes only the
 * `enabled` flag over whatever the file currently holds.
 */
class CustomItemsSubmenu implements Component {
	private list: SelectList;
	private prompt: PromptComponent | undefined;

	constructor(
		private readonly host: SubmenuHost,
		private readonly done: (value?: string) => void,
	) {
		this.list = this.buildList();
	}

	private states(): readonly CustomItemState[] {
		return this.host.customItemStates?.() ?? [];
	}

	private buildList(selectedIndex = 0): SelectList {
		const rows = customItemRows(this.states());
		const list = new SelectList(rows, 10, this.host.selectTheme);
		list.setSelectedIndex(selectedIndex);
		list.onCancel = () => this.done(customItemsSummary(this.states()));
		list.onSelect = (item) => (item.value === ADD_CUSTOM_ITEM_VALUE ? this.add() : this.toggle(item.value));
		return list;
	}

	private add(): void {
		if (!this.host.requestCustomItem) {
			this.host.notify("Add items to statusline-settings.json; see the pi-statusline README");
			return;
		}
		this.prompt = new PromptComponent(
			"What should the item show? (Enter for the agent to ask)",
			"",
			this.host.settingsTheme.hint,
			(value) => {
				this.prompt = undefined;
				// Close the whole menu before the message lands: the agent's reply
				// renders in the transcript, which the menu is drawn over.
				this.done(customItemsSummary(this.states()));
				this.host.requestCustomItem?.(value);
			},
			() => {
				this.prompt = undefined;
				this.host.requestRender();
			},
		);
		this.host.requestRender();
	}

	private toggle(id: string): void {
		if (id.startsWith("\u0000")) return;
		const settings = this.host.getSettings();
		const state = this.states().find((candidate) => candidate.id === id);
		if (!state) return;
		if (state.blocked === true && !state.enabled) {
			// Enabling an unparseable entry would only fail again on the next tick.
			this.host.notify(`${id} cannot run: ${state.error ?? "invalid entry"}`);
			return;
		}
		const index = settings.customItems.findIndex((item) => item.id === id);
		const target = settings.customItems[index];
		const customItems = [...settings.customItems];
		if (target) customItems[index] = { ...target, enabled: !target.enabled };
		else {
			// An item an extension provided has no entry until it is switched off,
			// and that entry is also what gives it a position the user controls.
			const entry: CustomItem = {
				id,
				enabled: false,
				kind: "extension",
				timeoutMs: DEFAULT_TIMEOUT_MS,
				source: { id, type: "extension", enabled: false },
			};
			customItems.push(entry);
		}
		this.host.commit({ ...settings, customItems });
		// Re-read the states rather than reusing the old index: writing an entry
		// for a registration can move it out of the appended tail and into order.
		const selected = this.states().findIndex((candidate) => candidate.id === id);
		this.list = this.buildList(Math.max(0, selected));
		this.host.requestRender();
	}

	invalidate(): void {
		this.prompt?.invalidate();
		this.list.invalidate();
	}

	render(width: number): string[] {
		if (this.prompt) return this.prompt.render(width);
		return [
			truncateToWidth(this.host.settingsTheme.hint("  Custom items"), width),
			"",
			...this.list.render(width),
			"",
			truncateToWidth(this.host.settingsTheme.hint("  Enter to enable/disable or add · Esc to go back"), width),
		];
	}

	handleInput(data: string): void {
		if (this.prompt) this.prompt.handleInput(data);
		else this.list.handleInput(data);
	}
}

export function createCustomItemsSubmenu(host: SubmenuHost): NonNullable<SettingItem["submenu"]> {
	return (_currentValue, done) => new CustomItemsSubmenu(host, done);
}
