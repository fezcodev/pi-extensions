import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pid } from "node:process";
import type { ExecResult } from "@earendil-works/pi-coding-agent";

/**
 * GitHub Event Streams (preview, waitlisted per account) for open PRs.
 *
 * Events only say that a PR changed; the tracker still reads the state with its
 * usual GraphQL lookup. What streams buy is when that lookup happens: right after
 * a push, a finished check suite or a merge, instead of on a timer.
 */

/** Everything that can move what the worktree line shows: head, checks and open/merged/closed. */
export const PR_EVENT_TYPES = [
	"com.github.pull_request.check_suite.status.changed.v1",
	"com.github.pull_request.head.changed.v1",
	"com.github.pull_request.state.changed.v1",
] as const;

/** The server sends a heartbeat within 15 s of the last line; this much silence means the connection is dead. */
export const EVENT_IDLE_TIMEOUT_MS = 45_000;
/** First retry after a stream fails; consecutive failures double it, up to the max. */
export const EVENT_RETRY_MS = 2_000;
export const EVENT_RETRY_MAX_MS = 5 * 60_000;
/** A stream that stayed up this long was healthy, so its next failure starts the backoff over. */
const EVENT_HEALTHY_AFTER_MS = 60_000;
/** An account without Event Streams is not asked again for this long, by any process on the host. */
export const EVENT_UNAVAILABLE_RETRY_MS = 6 * 60 * 60_000;
/** A PR GitHub refuses to subscribe to (no access, subscription cap) rests this long; polling covers it meanwhile. */
export const EVENT_REFUSED_RETRY_MS = 30 * 60_000;
/** Each account holds at most 100 subscriptions; one process never claims more than this many. */
export const EVENT_MAX_STREAMS = 20;
/** How long the host-wide "no access" marker is trusted before it is read again. */
const EVENT_HOST_RECHECK_MS = 5 * 60_000;

const PULL_URL = /^https:\/\/github\.com\/[^/\s?#]+\/[^/\s?#]+\/pull\/\d+$/;
// The bearer token goes to this URL, so it must be GitHub's own API host.
const EVENTS_URL = /^https:\/\/api\.github\.com\/event-subscriptions\/[^/\s?#]+\/events$/;

/** Event Streams exists only on github.com, and subscriptions take a PR's web URL. */
export function isStreamablePullRequestUrl(url: string | undefined): url is string {
	return typeof url === "string" && PULL_URL.test(url);
}

export interface ServerSentEvent {
	event: string;
	data: string;
	id?: string;
}

/** Incremental `text/event-stream` parser; comments (heartbeats) and fields it does not use are dropped. */
export class ServerSentEventParser {
	private buffer = "";
	private event = "";
	private data: string[] = [];
	private id: string | undefined;

	push(chunk: string): ServerSentEvent[] {
		this.buffer += chunk;
		const events: ServerSentEvent[] = [];
		while (true) {
			const match = /\r\n|\r|\n/.exec(this.buffer);
			// A lone trailing \r may be the first half of \r\n; wait for the next chunk.
			if (!match || (match[0] === "\r" && match.index === this.buffer.length - 1)) break;
			const line = this.buffer.slice(0, match.index);
			this.buffer = this.buffer.slice(match.index + match[0].length);
			if (line === "") {
				if (this.data.length > 0 || this.event) {
					const event: ServerSentEvent = { event: this.event || "message", data: this.data.join("\n") };
					if (this.id !== undefined) event.id = this.id;
					events.push(event);
				}
				this.event = "";
				this.data = [];
				this.id = undefined;
				continue;
			}
			if (line.startsWith(":")) continue;
			const colon = line.indexOf(":");
			const field = colon < 0 ? line : line.slice(0, colon);
			let value = colon < 0 ? "" : line.slice(colon + 1);
			if (value.startsWith(" ")) value = value.slice(1);
			if (field === "event") this.event = value;
			else if (field === "data") this.data.push(value);
			else if (field === "id") this.id = value;
		}
		return events;
	}
}

interface Subscription {
	eventsUrl: string;
	expiresAt: number;
}

type SubscribeResult =
	| { kind: "ok"; subscription: Subscription }
	| { kind: "unavailable" }
	| { kind: "refused" }
	| { kind: "failed" };

type ListenResult =
	| { kind: "resubscribe"; healthy: boolean; retryAfterMs?: undefined }
	| { kind: "reconnect"; healthy: boolean; retryAfterMs?: number }
	| { kind: "unauthorized" }
	| { kind: "unavailable" }
	| { kind: "refused" }
	| { kind: "failed"; healthy: boolean; retryAfterMs?: number };

// GitHub's wording for an account not admitted to the preview. Any other 403 (SSO, a secondary
// rate limit, one repository the token cannot see) is about this PR, not the account.
const NOT_ENABLED = /not enabled for this account/i;

/** Sorts a failed `gh api -X POST /event-subscriptions` by its HTTP status. */
export function classifySubscribeFailure(output: string): "unavailable" | "refused" | "failed" {
	if (NOT_ENABLED.test(output)) return "unavailable";
	if (/\bHTTP 40[134]\b|\bHTTP 422\b/.test(output)) return "refused";
	return "failed";
}

export function parseSubscription(stdout: string): Subscription | undefined {
	let value: unknown;
	try {
		value = JSON.parse(stdout);
	} catch {
		return undefined;
	}
	const body = value as { events_url?: unknown; expires_at?: unknown } | null;
	if (typeof body?.events_url !== "string" || !EVENTS_URL.test(body.events_url)) return undefined;
	const expiresAt = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
	return { eventsUrl: body.events_url, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Number.POSITIVE_INFINITY };
}

function retryAfterMs(response: Response): number | undefined {
	const seconds = Number(response.headers.get("retry-after"));
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

function streamEndOutcome(data: string): string | undefined {
	try {
		const outcome = (JSON.parse(data) as { outcome?: unknown; data?: { outcome?: unknown } } | null) ?? {};
		const value = outcome.outcome ?? outcome.data?.outcome;
		return typeof value === "string" ? value : undefined;
	} catch {
		return undefined;
	}
}

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

export interface PullRequestEventStreamsHost {
	exec(
		command: string,
		args: string[],
		options: { cwd?: string; timeout?: number; signal?: AbortSignal },
	): Promise<ExecResult>;
	/** Directory of the host-wide PR cache; holds the "no Event Streams access" marker. */
	cacheDir: string;
	/** Something about this PR may have changed; `connected` means events may have been missed before now. */
	onEvent(url: string, kind: "connected" | "event"): void;
	fetch?: FetchLike;
	now?: () => number;
	random?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** What the worktree tracker needs from a stream source; tests substitute their own. */
export interface PullRequestEventSource {
	/** The PRs to stream; anything else is closed. */
	watch(urls: readonly string[]): void;
	/** A stream is open for this PR, so its changes arrive as events rather than by polling. */
	isLive(url: string): boolean;
	dispose(): void;
}

interface Stream {
	controller: AbortController;
	live: boolean;
}

/** One SSE connection per watched PR, each with its own subscribe/reconnect loop. */
export class PullRequestEventStreams implements PullRequestEventSource {
	private readonly streams = new Map<string, Stream>();
	private readonly fetch: FetchLike;
	private readonly markerPath: string;
	private token: Promise<string | undefined> | undefined;
	private unavailableUntil = 0;
	private hostCheckedAt = Number.NEGATIVE_INFINITY;
	private hostCheck: Promise<void> | undefined;
	private disposed = false;

	constructor(private readonly host: PullRequestEventStreamsHost) {
		this.fetch = host.fetch ?? ((url, init) => fetch(url, init));
		this.markerPath = join(host.cacheDir, "events.json");
	}

	watch(urls: readonly string[]): void {
		if (this.disposed) return;
		const wanted = this.now() < this.unavailableUntil ? [] : urls.filter(isStreamablePullRequestUrl);
		const keep = new Set(wanted.slice(0, EVENT_MAX_STREAMS));
		for (const [url, stream] of this.streams) {
			if (keep.has(url)) continue;
			stream.controller.abort();
			this.streams.delete(url);
		}
		for (const url of keep) {
			if (this.streams.has(url)) continue;
			const stream: Stream = { controller: new AbortController(), live: false };
			this.streams.set(url, stream);
			this.run(url, stream)
				.catch(() => {})
				.finally(() => {
					stream.live = false;
					if (this.streams.get(url) === stream) this.streams.delete(url);
				});
		}
	}

	isLive(url: string): boolean {
		return this.streams.get(url)?.live === true;
	}

	dispose(): void {
		this.disposed = true;
		for (const stream of this.streams.values()) stream.controller.abort();
		this.streams.clear();
	}

	private now(): number {
		return this.host.now?.() ?? Date.now();
	}

	private jitter(ms: number): number {
		return Math.round(ms * (0.75 + (this.host.random?.() ?? Math.random()) * 0.5));
	}

	private async run(url: string, stream: Stream): Promise<void> {
		const signal = stream.controller.signal;
		await this.checkHost();
		let subscription: Subscription | undefined;
		let failures = 0;
		let retriedToken = false;
		const pause = (ms: number) => (this.host.sleep ?? sleep)(this.jitter(ms), signal);
		const backoff = () => pause(Math.min(EVENT_RETRY_MAX_MS, EVENT_RETRY_MS * 2 ** failures++));

		while (!signal.aborted && this.now() >= this.unavailableUntil) {
			if (!subscription || subscription.expiresAt <= this.now()) {
				const result = await this.subscribe(url, signal);
				if (signal.aborted) return;
				if (result.kind === "unavailable") return this.markUnavailable();
				if (result.kind === "refused") {
					await pause(EVENT_REFUSED_RETRY_MS);
					continue;
				}
				if (result.kind === "failed") {
					await backoff();
					continue;
				}
				subscription = result.subscription;
			}

			const result = await this.listen(url, stream, subscription.eventsUrl, signal);
			if (signal.aborted) return;
			if (result.kind === "unavailable") return this.markUnavailable();
			if (result.kind === "refused") {
				await pause(EVENT_REFUSED_RETRY_MS);
				continue;
			}
			if (result.kind === "unauthorized") {
				// A rotated gh token: re-read it once, then treat a second refusal as an outage.
				this.token = undefined;
				if (!retriedToken) {
					retriedToken = true;
					continue;
				}
				await backoff();
				continue;
			}
			retriedToken = false;
			if (result.healthy) failures = 0;
			if (result.kind === "resubscribe") subscription = undefined;
			if (result.retryAfterMs !== undefined) await pause(result.retryAfterMs);
			else if (result.kind === "reconnect" && result.healthy) await pause(EVENT_RETRY_MS);
			else await backoff();
		}
	}

	private async subscribe(url: string, signal: AbortSignal): Promise<SubscribeResult> {
		const args = ["api", "--hostname", "github.com", "-X", "POST", "/event-subscriptions", "-f", `resource_url=${url}`];
		for (const type of PR_EVENT_TYPES) args.push("-f", `event_types[]=${type}`);
		let result: ExecResult;
		try {
			// Creating an identical subscription returns the existing one, so sibling processes share it.
			result = await this.host.exec("gh", args, { timeout: 8_000, signal });
		} catch {
			return { kind: "failed" };
		}
		if (result.code !== 0) return { kind: classifySubscribeFailure(`${result.stderr}\n${result.stdout}`) };
		const subscription = parseSubscription(result.stdout);
		return subscription ? { kind: "ok", subscription } : { kind: "failed" };
	}

	private readToken(signal: AbortSignal): Promise<string | undefined> {
		this.token ??= this.host
			.exec("gh", ["auth", "token", "--hostname", "github.com"], { timeout: 5_000, signal })
			.then((result) => (result.code === 0 ? result.stdout.trim() || undefined : undefined))
			.catch(() => undefined)
			.then((token) => {
				if (!token) this.token = undefined;
				return token;
			});
		return this.token;
	}

	private async listen(url: string, stream: Stream, eventsUrl: string, signal: AbortSignal): Promise<ListenResult> {
		const token = await this.readToken(signal);
		if (!token) return { kind: "failed", healthy: false };
		const connection = new AbortController();
		const abort = () => connection.abort();
		signal.addEventListener("abort", abort, { once: true });
		let idle: ReturnType<typeof setTimeout> | undefined;
		const touch = () => {
			if (idle) clearTimeout(idle);
			idle = setTimeout(abort, EVENT_IDLE_TIMEOUT_MS);
			idle.unref?.();
		};
		let openedAt: number | undefined;
		const healthy = () => openedAt !== undefined && this.now() - openedAt >= EVENT_HEALTHY_AFTER_MS;
		try {
			touch();
			const response = await this.fetch(eventsUrl, {
				headers: { Accept: "text/event-stream", Authorization: `Bearer ${token}` },
				signal: connection.signal,
			});
			if (response.status === 401) return { kind: "unauthorized" };
			if (response.status === 403) {
				const body = await response.text().catch(() => "");
				return NOT_ENABLED.test(body) ? { kind: "unavailable" } : { kind: "refused" };
			}
			if (response.status === 404) return { kind: "resubscribe", healthy: false };
			if (response.status !== 200 || !response.body) {
				const retryAfter = retryAfterMs(response);
				return retryAfter === undefined
					? { kind: "failed", healthy: false }
					: { kind: "failed", healthy: false, retryAfterMs: retryAfter };
			}
			openedAt = this.now();
			stream.live = true;
			// Nothing that happened before the stream opened is replayed; the tracker catches up with one lookup.
			this.host.onEvent(url, "connected");
			const parser = new ServerSentEventParser();
			const decoder = new TextDecoder();
			for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
				touch();
				for (const event of parser.push(decoder.decode(chunk, { stream: true }))) {
					if (event.event === "github.stream.end") {
						return streamEndOutcome(event.data) === "subscription_ended"
							? { kind: "resubscribe", healthy: healthy() }
							: { kind: "reconnect", healthy: healthy() };
					}
					if (event.event.startsWith("com.github.")) this.host.onEvent(url, "event");
				}
			}
			// Ended without github.stream.end: reconnect, as the docs prescribe.
			return { kind: "reconnect", healthy: healthy() };
		} catch {
			return { kind: "failed", healthy: healthy() };
		} finally {
			stream.live = false;
			if (idle) clearTimeout(idle);
			signal.removeEventListener("abort", abort);
			connection.abort();
		}
	}

	/** Reads the host-wide marker another process may have left; at most once per recheck window. */
	private checkHost(): Promise<void> {
		if (this.now() - this.hostCheckedAt < EVENT_HOST_RECHECK_MS) return Promise.resolve();
		this.hostCheck ??= (async () => {
			try {
				const value = (JSON.parse(await readFile(this.markerPath, "utf8")) as { unavailableUntil?: unknown })
					.unavailableUntil;
				if (typeof value === "number" && Number.isFinite(value)) {
					this.unavailableUntil = Math.max(this.unavailableUntil, value);
				}
			} catch {
				// No marker: nobody on this host has been refused.
			}
			this.hostCheckedAt = this.now();
			this.hostCheck = undefined;
		})();
		return this.hostCheck;
	}

	private async markUnavailable(): Promise<void> {
		this.unavailableUntil = this.now() + EVENT_UNAVAILABLE_RETRY_MS;
		for (const stream of this.streams.values()) stream.controller.abort();
		const temporary = `${this.markerPath}.${pid}.tmp`;
		try {
			await mkdir(this.host.cacheDir, { recursive: true, mode: 0o700 });
			await writeFile(temporary, JSON.stringify({ unavailableUntil: this.unavailableUntil }), { mode: 0o600 });
			await rename(temporary, this.markerPath);
		} catch {
			// The marker only spares siblings one refused request each.
			await unlink(temporary).catch(() => {});
		}
	}
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		timer.unref?.();
		signal.addEventListener("abort", done, { once: true });
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
	});
}
