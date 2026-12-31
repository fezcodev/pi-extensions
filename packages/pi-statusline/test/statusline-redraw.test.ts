import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	type Component,
	ScrollView,
	type Terminal,
	Text,
	TuiAltScreen,
	TuiMainScreen,
	visibleWidth,
	VStack,
} from "@earendil-works/pi-tui";
import {
	DEFAULT_IDLE_INTERVAL_MS,
	DEFAULT_MIN_GAP_MS,
	DEFAULT_ROW_REFRESH_INTERVAL_MS,
	FullRedrawScheduler,
	type RedrawTarget,
} from "../redraw.ts";

interface FakeTarget extends RedrawTarget {
	mode: string;
	forced: number;
	unforced: number;
}

function fakeTarget(mode: string): FakeTarget {
	return {
		mode,
		forced: 0,
		unforced: 0,
		requestRender(force?: boolean): void {
			if (force) this.forced += 1;
			else this.unforced += 1;
		},
		renderNow(force?: boolean): void {
			this.requestRender(force);
		},
	};
}

class FakeTerminal implements Terminal {
	readonly columns = 20;
	constructor(readonly rows = 2) {}
	readonly kittyProtocolActive = false;
	readonly writes: string[] = [];

	start(): void {}
	stop(): void {}
	drainInput(): Promise<void> {
		return Promise.resolve();
	}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

interface Harness {
	scheduler: FullRedrawScheduler;
	tick: (intervalMs: number) => void;
	advance: (ms: number) => void;
	scheduled: number;
	cancelled: number;
	intervals: number[];
}

function harness(
	options: { minGapMs?: number; rowRefreshIntervalMs?: number; idleIntervalMs?: number } = {},
): Harness {
	let now = 1_000;
	let nextHandle = 0;
	const callbacks = new Map<number, { callback: () => void; intervalMs: number }>();
	const state = {
		scheduled: 0,
		cancelled: 0,
		intervals: [] as number[],
		tick: (intervalMs: number) => {
			for (const scheduled of callbacks.values()) {
				if (scheduled.intervalMs === intervalMs) scheduled.callback();
			}
		},
		advance: (ms: number) => {
			now += ms;
		},
	};
	const scheduler = new FullRedrawScheduler({
		...options,
		now: () => now,
		schedule: (callback, intervalMs) => {
			const handle = nextHandle++;
			callbacks.set(handle, { callback, intervalMs });
			state.scheduled += 1;
			state.intervals.push(intervalMs);
			return handle;
		},
		cancel: (handle) => {
			callbacks.delete(handle as number);
			state.cancelled += 1;
		},
	});
	return Object.assign(state, { scheduler }) as Harness;
}

test("request forces a full redraw in fullscreen mode", () => {
	const h = harness();
	const target = fakeTarget("fullscreen");
	h.scheduler.attach(target);

	assert.equal(h.scheduler.request(), true);
	assert.equal(target.forced, 1);
	assert.equal(target.unforced, 0);
});

test("request is a no-op in regular mode", () => {
	const h = harness();
	const target = fakeTarget("regular");
	h.scheduler.attach(target);

	assert.equal(h.scheduler.request(), false);
	assert.equal(target.forced, 0);
});

test("request follows runtime tui mode switches", () => {
	const h = harness({ minGapMs: 0 });
	const target = fakeTarget("regular");
	h.scheduler.attach(target);

	assert.equal(h.scheduler.request(), false);
	target.mode = "fullscreen";
	assert.equal(h.scheduler.request(), true);
	target.mode = "regular";
	assert.equal(h.scheduler.request(), false);
	assert.equal(target.forced, 1);
});

test("request is throttled to the minimum gap", () => {
	const h = harness({ minGapMs: 5_000 });
	const target = fakeTarget("fullscreen");
	h.scheduler.attach(target);

	assert.equal(h.scheduler.request(), true);
	h.advance(4_999);
	assert.equal(h.scheduler.request(), false);
	h.advance(1);
	assert.equal(h.scheduler.request(), true);
	assert.equal(target.forced, 2);
});

test("decorate makes footer bytes change without changing visible contents", () => {
	const h = harness();
	const target = fakeTarget("fullscreen");
	h.scheduler.attach(target);
	const source = ["first", "second"];

	const first = h.scheduler.decorate(source);
	const samePhase = h.scheduler.decorate(source);
	h.scheduler.repairRows();
	const second = h.scheduler.decorate(source);
	h.scheduler.repairRows();
	const third = h.scheduler.decorate(source);
	const empty = h.scheduler.decorate([""]);

	assert.deepEqual(first, samePhase);
	assert.notDeepEqual(first, second);
	assert.deepEqual(first, third);
	assert.deepEqual(first.map(visibleWidth), source.map(visibleWidth));
	assert.deepEqual(second.map(visibleWidth), source.map(visibleWidth));
	assert.equal(visibleWidth(empty[0] ?? ""), 0);
	assert.ok(first.every((line, index) => line.endsWith(source[index] ?? "")));
	assert.ok(second.every((line, index) => line.endsWith(source[index] ?? "")));
});

test("decorated rows are re-emitted by Pi's fullscreen differential renderer", () => {
	const terminal = new FakeTerminal();
	const tui = new TuiAltScreen(terminal);
	const scheduler = new FullRedrawScheduler({ rowRefreshIntervalMs: 60_000, idleIntervalMs: 60_000 });
	scheduler.attach(tui);
	tui.setLayoutRoot({
		render: () => scheduler.decorate(["footer"]),
		invalidate(): void {},
	});

	try {
		tui.start();
		tui.renderNow(true);
		terminal.writes.length = 0;

		tui.renderNow();
		const unchangedFrame = terminal.writes.join("");
		terminal.writes.length = 0;
		scheduler.repairRows();
		tui.renderNow();
		const repairedFrame = terminal.writes.join("");

		assert.doesNotMatch(unchangedFrame, /\x1b\[1;1H\x1b\[2K/);
		assert.match(repairedFrame, /\x1b\[1;1H\x1b\[2K/);
	} finally {
		scheduler.detach();
		tui.stop({ preserveScreen: true });
	}
});

test("decorate is inert outside fullscreen mode", () => {
	const h = harness();
	const target = fakeTarget("regular");
	const source = ["status"];
	h.scheduler.attach(target);

	assert.equal(h.scheduler.decorate(source), source);
});

test("row repair advances the marker and draws a normal frame", () => {
	const h = harness();
	const target = fakeTarget("fullscreen");
	h.scheduler.attach(target);
	const before = h.scheduler.decorate(["status"]);

	assert.equal(h.scheduler.repairRows(), true);
	const after = h.scheduler.decorate(["status"]);
	assert.notDeepEqual(before, after);
	assert.equal(target.unforced, 1);
	assert.equal(target.forced, 0);
});

test("ordinary renders keep footer bytes stable between repair ticks", () => {
	const h = harness();
	const target = fakeTarget("fullscreen");
	h.scheduler.attach(target);

	const first = h.scheduler.decorate(["status"]);
	h.advance(10_000);
	const second = h.scheduler.decorate(["status"]);
	assert.deepEqual(first, second);
	assert.equal(target.unforced, 0);
});

test("row repair is a no-op in regular mode", () => {
	const h = harness();
	const target = fakeTarget("regular");
	h.scheduler.attach(target);

	assert.equal(h.scheduler.repairRows(), false);
	assert.equal(target.unforced, 0);
});

test("both sweeps repair without agent activity", () => {
	const rowInterval = 1_000;
	const fullInterval = 30_000;
	const h = harness({ minGapMs: 0, rowRefreshIntervalMs: rowInterval, idleIntervalMs: fullInterval });
	const target = fakeTarget("fullscreen");
	h.scheduler.attach(target);

	h.tick(rowInterval);
	h.tick(fullInterval);
	assert.equal(target.unforced, 1);
	assert.equal(target.forced, 1);
});

test("requests are no-ops before attach and after detach", () => {
	const h = harness({ minGapMs: 0 });
	const target = fakeTarget("fullscreen");

	assert.equal(h.scheduler.request(), false);
	assert.equal(h.scheduler.repairRows(), false);
	h.scheduler.attach(target);
	assert.equal(h.scheduler.request(), true);
	assert.equal(h.scheduler.repairRows(), true);
	h.scheduler.detach();
	assert.equal(h.scheduler.request(), false);
	assert.equal(h.scheduler.repairRows(), false);
	assert.equal(target.forced, 1);
	assert.equal(target.unforced, 1);
});

test("attach replaces both previous repair sweeps", () => {
	const h = harness();
	h.scheduler.attach(fakeTarget("fullscreen"));
	h.scheduler.attach(fakeTarget("fullscreen"));

	assert.equal(h.scheduled, 4);
	assert.equal(h.cancelled, 2);
});

test("detach is idempotent", () => {
	const h = harness();
	h.scheduler.attach(fakeTarget("fullscreen"));
	h.scheduler.detach();
	h.scheduler.detach();

	assert.equal(h.cancelled, 2);
});

test("attach schedules the targeted and full redraw cadences", () => {
	const h = harness({ rowRefreshIntervalMs: 750, idleIntervalMs: 25_000 });
	h.scheduler.attach(fakeTarget("fullscreen"));

	assert.deepEqual(h.intervals, [750, 25_000]);
});

test("defaults keep targeted repair prompt and forced redraws rare", () => {
	assert.ok(DEFAULT_ROW_REFRESH_INTERVAL_MS >= 250);
	assert.ok(DEFAULT_MIN_GAP_MS >= 1_000);
	assert.ok(DEFAULT_IDLE_INTERVAL_MS >= DEFAULT_MIN_GAP_MS);
	assert.ok(DEFAULT_IDLE_INTERVAL_MS > DEFAULT_ROW_REFRESH_INTERVAL_MS);
});

/** A transcript above the statusline in Pi's own fullscreen renderer, as Pi lays them out. */
function fullscreenSession(t: TestContext) {
	const h = harness({ minGapMs: 0 });
	const terminal = new FakeTerminal(4);
	const tui = new TuiAltScreen(terminal);
	const status = { text: "session id" };
	const footer: Component = {
		render: () => h.scheduler.decorate([status.text]),
		invalidate(): void {},
	};
	const transcript = new ScrollView(new Text(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"), 0, 0), {
		follow: "end",
		primary: true,
	});
	h.scheduler.attach(tui);
	tui.setLayoutRoot(new VStack([{ component: transcript, basis: 0, grow: 1 }, footer]));
	tui.start();
	tui.renderNow();
	t.after(() => {
		h.scheduler.detach();
		tui.stop({ preserveScreen: true });
	});
	/** What the sweeps of one minute write. */
	const idleMinute = (): string[] => {
		terminal.writes.length = 0;
		for (let second = 1; second <= 60; second++) {
			h.tick(DEFAULT_ROW_REFRESH_INTERVAL_MS);
			if (second % 30 === 0) h.tick(DEFAULT_IDLE_INTERVAL_MS);
		}
		return [...terminal.writes];
	};
	return { tui, status, idleMinute };
}

const FOOTER_REPAINT = /\x1b\[4;1H\x1b\[2K/;
const SCREEN_CLEAR = /\x1b\[2J/;

function assertOneRepair(writes: string[]): void {
	assert.equal(writes.length, 2);
	assert.match(writes[0]!, FOOTER_REPAINT);
	assert.doesNotMatch(writes[0]!, SCREEN_CLEAR);
	assert.match(writes[1]!, FOOTER_REPAINT);
	assert.match(writes[1]!, SCREEN_CLEAR);
}

test("an idle session gets one row repair and one full redraw, then no writes", (t) => {
	const session = fullscreenSession(t);

	assertOneRepair(session.idleMinute());
	assert.deepEqual(session.idleMinute(), []);
});

test("each new frame is repaired once, also when it changed nothing on screen", (t) => {
	const session = fullscreenSession(t);
	session.idleMinute();

	session.tui.renderNow();
	assertOneRepair(session.idleMinute());
	session.status.text = "other session";
	session.tui.renderNow();
	assertOneRepair(session.idleMinute());
	assert.deepEqual(session.idleMinute(), []);
});

test("a frame that only scrolls is repaired although Pi does not lay out the footer", async (t) => {
	const session = fullscreenSession(t);
	session.idleMinute();
	const before = session.tui.getScreenLines();

	session.tui.scrollBy(-3);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.notDeepEqual(session.tui.getScreenLines(), before);
	assertOneRepair(session.idleMinute());
	assert.deepEqual(session.idleMinute(), []);
});

test("a repair stays silent afterwards when Pi lays the footer out twice in a frame", () => {
	const h = harness({ minGapMs: 0 });
	const target = fakeTarget("fullscreen");
	target.renderNow = (force) => {
		target.requestRender(force);
		h.scheduler.decorate(["status"]);
		h.scheduler.decorate(["status"]);
	};
	h.scheduler.attach(target);

	for (let i = 0; i < 5; i++) {
		h.tick(DEFAULT_ROW_REFRESH_INTERVAL_MS);
		h.tick(DEFAULT_IDLE_INTERVAL_MS);
	}
	assert.equal(target.unforced, 1);
	assert.equal(target.forced, 1);
});

test("a session that draws all the time is repaired on every sweep", () => {
	const h = harness({ minGapMs: 0 });
	const target = fakeTarget("fullscreen");
	h.scheduler.attach(target);

	for (let i = 0; i < 5; i++) {
		h.scheduler.decorate(["status"]);
		h.tick(DEFAULT_ROW_REFRESH_INTERVAL_MS);
		h.scheduler.decorate(["status"]);
		h.tick(DEFAULT_IDLE_INTERVAL_MS);
	}
	assert.equal(target.unforced, 5);
	assert.equal(target.forced, 5);
});

test("a throttled full redraw stays due", () => {
	const h = harness({ minGapMs: 5_000 });
	const target = fakeTarget("fullscreen");
	h.scheduler.attach(target);

	h.scheduler.request();
	h.tick(DEFAULT_IDLE_INTERVAL_MS);
	assert.equal(target.forced, 1);
	h.advance(DEFAULT_IDLE_INTERVAL_MS);
	h.tick(DEFAULT_IDLE_INTERVAL_MS);
	assert.equal(target.forced, 2);
});

test("the sweeps write nothing in Pi's regular mode", (t) => {
	const h = harness({ minGapMs: 0 });
	const terminal = new FakeTerminal(4);
	const tui = new TuiMainScreen(terminal);
	h.scheduler.attach(tui);
	tui.addChild({ render: () => h.scheduler.decorate(["status"]), invalidate(): void {} });
	tui.start();
	tui.renderNow();
	t.after(() => {
		h.scheduler.detach();
		tui.stop({ preserveScreen: true });
	});
	terminal.writes.length = 0;

	h.tick(DEFAULT_ROW_REFRESH_INTERVAL_MS);
	h.tick(DEFAULT_IDLE_INTERVAL_MS);
	assert.deepEqual(terminal.writes, []);
});
