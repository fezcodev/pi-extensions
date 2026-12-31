/**
 * Fullscreen TUI artifact repair.
 *
 * Pi's fullscreen (alt-screen) renderer writes rows differentially: a row whose
 * rendered content is byte-identical to the previous frame is never re-emitted.
 * Once terminal cells desync from Pi's row cache, static statusline rows can
 * therefore retain stale text indefinitely.
 *
 * This scheduler repairs the screen in two layers:
 *
 * 1. A short timer alternates between two visually equivalent ANSI reset
 *    prefixes and draws a normal frame. Only the statusline rows compare as
 *    changed.
 * 2. A slower timer forces a full redraw, for corruption outside the footer.
 *
 * Each layer repairs once after Pi's last frame and then stays silent: an idle
 * session must not write to its terminal, because every write travels to each
 * attached client.
 *
 * Both layers are fullscreen-only. Regular mode already reprints its block and
 * does not need a periodic render.
 */

/** Minimum spacing between forced full redraws. */
export const DEFAULT_MIN_GAP_MS = 5_000;
/** How often to repaint the statusline rows while Pi draws frames. */
export const DEFAULT_ROW_REFRESH_INTERVAL_MS = 1_000;
/** How often to redraw the whole screen while Pi draws frames. */
export const DEFAULT_IDLE_INTERVAL_MS = 30_000;

const ANSI_RESET = "\x1b[0m";

/** The subset of Pi's TUI surface this scheduler needs. */
export interface RedrawTarget {
	readonly mode: string;
	requestRender(force?: boolean): void;
	renderNow(force?: boolean): void;
	/** The rows of the last frame. Only Pi's fullscreen renderer has it. */
	getScreenLines?(): string[];
}

interface FullRedrawSchedulerOptions {
	minGapMs?: number;
	rowRefreshIntervalMs?: number;
	idleIntervalMs?: number;
	now?: () => number;
	schedule?: (callback: () => void, intervalMs: number) => unknown;
	cancel?: (handle: unknown) => void;
}

function defaultSchedule(callback: () => void, intervalMs: number): unknown {
	const timer = setInterval(callback, intervalMs);
	// Never hold the process open just to repair cosmetic artifacts.
	(timer as { unref?: () => void }).unref?.();
	return timer;
}

function defaultCancel(handle: unknown): void {
	clearInterval(handle as ReturnType<typeof setInterval>);
}

export class FullRedrawScheduler {
	private target: RedrawTarget | undefined;
	private rowRefreshHandle: unknown;
	private fullRedrawHandle: unknown;
	private lastRedrawAt = Number.NEGATIVE_INFINITY;
	private decorationPhase = 0;
	/** Whether Pi drew a frame since the statusline rows, or the whole screen, were last repaired. */
	private rowsDue = true;
	private screenDue = true;
	private repairedScreen: string[] = [];
	private readonly minGapMs: number;
	private readonly rowRefreshIntervalMs: number;
	private readonly idleIntervalMs: number;
	private readonly now: () => number;
	private readonly schedule: (callback: () => void, intervalMs: number) => unknown;
	private readonly cancel: (handle: unknown) => void;

	constructor(options: FullRedrawSchedulerOptions = {}) {
		this.minGapMs = options.minGapMs ?? DEFAULT_MIN_GAP_MS;
		this.rowRefreshIntervalMs = options.rowRefreshIntervalMs ?? DEFAULT_ROW_REFRESH_INTERVAL_MS;
		this.idleIntervalMs = options.idleIntervalMs ?? DEFAULT_IDLE_INTERVAL_MS;
		this.now = options.now ?? Date.now;
		this.schedule = options.schedule ?? defaultSchedule;
		this.cancel = options.cancel ?? defaultCancel;
	}

	/** Bind to the TUI that owns the footer and start both repair sweeps. */
	attach(target: RedrawTarget): void {
		this.detach();
		this.target = target;
		this.lastRedrawAt = Number.NEGATIVE_INFINITY;
		this.decorationPhase = 0;
		this.rowsDue = true;
		this.screenDue = true;
		this.repairedScreen = [];
		this.rowRefreshHandle = this.schedule(() => {
			this.repairRows();
		}, this.rowRefreshIntervalMs);
		this.fullRedrawHandle = this.schedule(() => {
			this.repairScreen();
		}, this.idleIntervalMs);
	}

	detach(): void {
		if (this.rowRefreshHandle !== undefined) this.cancel(this.rowRefreshHandle);
		if (this.fullRedrawHandle !== undefined) this.cancel(this.fullRedrawHandle);
		this.rowRefreshHandle = undefined;
		this.fullRedrawHandle = undefined;
		this.target = undefined;
	}

	/**
	 * Make footer rows byte-different without changing their visible contents.
	 * Pi will then clear and repaint those rows during an ordinary differential
	 * render instead of requiring a full-screen clear.
	 */
	decorate(lines: string[]): string[] {
		if (this.target?.mode !== "fullscreen") return lines;
		this.rowsDue = true;
		this.screenDue = true;
		const prefix = this.decorationPhase === 0 ? ANSI_RESET : `${ANSI_RESET}${ANSI_RESET}`;
		return lines.map((line) => `${prefix}${line}`);
	}

	/**
	 * Advance the invisible footer marker and draw an ordinary frame, if Pi drew
	 * one since the last repair. Returns whether it repaired.
	 */
	repairRows(): boolean {
		const target = this.target;
		if (!target || target.mode !== "fullscreen") return false;
		this.noteViewFrames(target);
		if (!this.rowsDue) return false;
		this.decorationPhase = (this.decorationPhase + 1) % 2;
		this.draw(target);
		return true;
	}

	/** Force a full redraw, if Pi drew a frame since the last one and the throttle allows it. */
	repairScreen(): boolean {
		const target = this.target;
		if (!target || target.mode !== "fullscreen") return false;
		this.noteViewFrames(target);
		if (!this.screenDue || !this.passThrottle()) return false;
		this.draw(target, true);
		this.screenDue = false;
		return true;
	}

	/**
	 * Ask for a forced full redraw. No-ops outside fullscreen mode and while
	 * throttled. Returns whether a redraw was actually requested.
	 */
	request(): boolean {
		const target = this.target;
		if (!target || target.mode !== "fullscreen" || !this.passThrottle()) return false;
		target.requestRender(true);
		return true;
	}

	private passThrottle(): boolean {
		const now = this.now();
		if (now - this.lastRedrawAt < this.minGapMs) return false;
		this.lastRedrawAt = now;
		return true;
	}

	/**
	 * Draw a repair that does not count as one of Pi's frames. Pi lays the footer
	 * out more than once in a frame, so the flag is cleared after a synchronous
	 * render rather than in decorate().
	 */
	private draw(target: RedrawTarget, force = false): void {
		target.renderNow(force);
		this.rowsDue = false;
		this.repairedScreen = target.getScreenLines?.() ?? [];
	}

	/** Pi reuses the footer's last output when it only scrolls, so decorate() misses those frames. */
	private noteViewFrames(target: RedrawTarget): void {
		const screen = target.getScreenLines?.() ?? [];
		const repaired = this.repairedScreen;
		if (screen.length === repaired.length && screen.every((line, row) => line === repaired[row])) return;
		this.rowsDue = true;
		this.screenDue = true;
	}
}
