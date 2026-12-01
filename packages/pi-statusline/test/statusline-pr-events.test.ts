import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	classifySubscribeFailure,
	EVENT_MAX_STREAMS,
	EVENT_REFUSED_RETRY_MS,
	type FetchLike,
	isStreamablePullRequestUrl,
	PR_EVENT_TYPES,
	PullRequestEventStreams,
	parseSubscription,
	ServerSentEventParser,
} from "../pr-events.ts";

const PR_URL = "https://github.com/hank-warren/pi-extensions/pull/10";

async function eventually(condition: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 400 && !condition(); attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.ok(condition(), "condition never became true");
}

function ok(stdout: string) {
	return { stdout, stderr: "", code: 0, killed: false, truncated: false };
}

/** `gh` as the streams call it: subscription creation and `auth token`. */
function fakeGh() {
	const subscribes: string[][] = [];
	let tokenReads = 0;
	let token = "tok-1";
	let refuse: string | undefined;
	return {
		subscribes,
		get tokenReads() {
			return tokenReads;
		},
		setToken(value: string) {
			token = value;
		},
		refuseWith(stderr: string | undefined) {
			refuse = stderr;
		},
		exec: async (command: string, args: string[]) => {
			assert.equal(command, "gh");
			if (args[0] === "auth") {
				tokenReads++;
				return ok(`${token}\n`);
			}
			subscribes.push(args);
			if (refuse) return { stdout: "", stderr: refuse, code: 1, killed: false, truncated: false };
			const id = `sub-${subscribes.length}`;
			return ok(
				JSON.stringify({
					id,
					resource_url: PR_URL,
					expires_at: "2099-01-01T00:00:00Z",
					events_url: `https://api.github.com/event-subscriptions/${id}/events`,
				}),
			);
		},
	};
}

interface Connection {
	url: string;
	authorization: string;
	signal: AbortSignal;
	push(text: string): void;
	close(): void;
}

/** An SSE endpoint whose connections the test writes to; non-200 statuses are queued per request. */
function fakeServer() {
	const connections: Connection[] = [];
	const statuses: number[] = [];
	const fetch: FetchLike = async (url, init) => {
		const status = statuses.shift() ?? 200;
		if (status === 403) return new Response('{"message":"You have exceeded a secondary rate limit"}', { status });
		if (status !== 200) return new Response("{}", { status });
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const body = new ReadableStream<Uint8Array>({
			start(value) {
				controller = value;
			},
		});
		const encoder = new TextEncoder();
		init.signal.addEventListener("abort", () => {
			try {
				controller.error(new Error("aborted"));
			} catch {
				// Already closed.
			}
		});
		connections.push({
			url,
			authorization: init.headers.Authorization ?? "",
			signal: init.signal,
			push: (text) => controller.enqueue(encoder.encode(text)),
			close: () => controller.close(),
		});
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	return { connections, statuses, fetch };
}

function streams(cacheDir: string, gh: ReturnType<typeof fakeGh>, server: ReturnType<typeof fakeServer>) {
	const events: Array<[string, string]> = [];
	const instance = new PullRequestEventStreams({
		exec: gh.exec,
		fetch: server.fetch,
		cacheDir,
		onEvent: (url, kind) => events.push([url, kind]),
		// Retries happen at once; the loop's own logic is what is under test.
		sleep: async () => {},
	});
	return { instance, events };
}

test("the SSE parser joins split chunks, skips heartbeats and keeps multi-line data", () => {
	const parser = new ServerSentEventParser();
	assert.deepEqual(parser.push(": heartbeat\n\nevent: com.github.pull_request.head"), []);
	assert.deepEqual(parser.push(".changed.v1\r\nid: 7\r\ndata: {\"a\":\r"), []);
	assert.deepEqual(parser.push("\ndata: 1}\r\n\r\n"), [
		{ event: "com.github.pull_request.head.changed.v1", data: "{\"a\":\n1}", id: "7" },
	]);
	assert.deepEqual(parser.push("data: plain\n\n"), [{ event: "message", data: "plain" }]);
});

test("only github.com pull request URLs are streamed, and only to GitHub's API host", () => {
	assert.ok(isStreamablePullRequestUrl(PR_URL));
	assert.ok(!isStreamablePullRequestUrl("https://ghe.example.com/a/b/pull/1"));
	assert.ok(!isStreamablePullRequestUrl(`${PR_URL}/files`));
	assert.ok(!isStreamablePullRequestUrl(undefined));
	assert.equal(
		parseSubscription(JSON.stringify({ events_url: "https://evil.example/event-subscriptions/1/events" })),
		undefined,
		"the bearer token is never sent anywhere but api.github.com",
	);
	const parsed = parseSubscription(
		JSON.stringify({ events_url: "https://api.github.com/event-subscriptions/9/events", expires_at: "2099-01-01T00:00:00Z" }),
	);
	assert.equal(parsed?.eventsUrl, "https://api.github.com/event-subscriptions/9/events");
	assert.equal(parsed?.expiresAt, Date.parse("2099-01-01T00:00:00Z"));
});

test("subscription failures separate a waitlisted account from a refused PR and an outage", () => {
	assert.equal(classifySubscribeFailure("gh: Event subscriptions are not enabled for this account (HTTP 403)"), "unavailable");
	assert.equal(
		classifySubscribeFailure("gh: Resource protected by organization SAML enforcement (HTTP 403)"),
		"refused",
		"a 403 about one PR's repository never switches streams off for the host",
	);
	assert.equal(classifySubscribeFailure("gh: Subscription limit exceeded (HTTP 422)"), "refused");
	assert.equal(classifySubscribeFailure("gh: Not Found (HTTP 404)"), "refused");
	assert.equal(classifySubscribeFailure("gh: Service Unavailable (HTTP 503)"), "failed");
	assert.equal(classifySubscribeFailure("error connecting to api.github.com"), "failed");
});

test("a watched PR is subscribed, streamed, and reports events until it is unwatched", async (t) => {
	const cacheDir = await mkdtemp(join(tmpdir(), "pi-statusline-events-"));
	t.after(() => rm(cacheDir, { recursive: true, force: true }));
	const gh = fakeGh();
	const server = fakeServer();
	const { instance, events } = streams(cacheDir, gh, server);
	t.after(() => instance.dispose());

	instance.watch([PR_URL, "https://ghe.example.com/a/b/pull/1"]);
	await eventually(() => instance.isLive(PR_URL));
	assert.equal(gh.subscribes.length, 1, "non-github.com PRs are left to polling");
	const args = gh.subscribes[0] ?? [];
	assert.ok(args.includes("POST") && args.includes("/event-subscriptions"));
	assert.ok(args.includes(`resource_url=${PR_URL}`));
	for (const type of PR_EVENT_TYPES) assert.ok(args.includes(`event_types[]=${type}`), type);
	assert.equal(server.connections[0]?.url, "https://api.github.com/event-subscriptions/sub-1/events");
	assert.equal(server.connections[0]?.authorization, "Bearer tok-1");
	assert.deepEqual(events, [[PR_URL, "connected"]], "opening a stream asks for a catch-up lookup");

	server.connections[0]?.push(": keepalive\n\n");
	server.connections[0]?.push('event: com.github.pull_request.check_suite.status.changed.v1\ndata: {"data":{"conclusion":"success"}}\n\n');
	await eventually(() => events.length === 2);
	assert.deepEqual(events[1], [PR_URL, "event"]);

	// The subscription expired: subscribe again, reconnect, and catch up again.
	server.connections[0]?.push('event: github.stream.end\ndata: {"data":{"outcome":"subscription_ended"}}\n\n');
	await eventually(() => server.connections.length === 2 && instance.isLive(PR_URL));
	assert.equal(gh.subscribes.length, 2);
	assert.deepEqual(events.at(-1), [PR_URL, "connected"]);

	// A plain reconnect keeps the subscription.
	server.connections[1]?.push('event: github.stream.end\ndata: {"data":{"outcome":"reconnect"}}\n\n');
	await eventually(() => server.connections.length === 3 && instance.isLive(PR_URL));
	assert.equal(gh.subscribes.length, 2);
	assert.equal(gh.tokenReads, 1, "the token is read once and reused");

	instance.watch([]);
	assert.equal(instance.isLive(PR_URL), false);
	await eventually(() => server.connections[2]?.signal.aborted === true);
});

test("a rotated token is re-read once, and a missing subscription is re-created", async (t) => {
	const cacheDir = await mkdtemp(join(tmpdir(), "pi-statusline-events-"));
	t.after(() => rm(cacheDir, { recursive: true, force: true }));
	const gh = fakeGh();
	const server = fakeServer();
	const { instance } = streams(cacheDir, gh, server);
	t.after(() => instance.dispose());

	server.statuses.push(401, 404);
	gh.setToken("tok-2");
	instance.watch([PR_URL]);
	await eventually(() => instance.isLive(PR_URL));
	assert.equal(gh.tokenReads, 2, "401 drops the cached token");
	assert.equal(gh.subscribes.length, 2, "404 re-subscribes");
	assert.equal(server.connections[0]?.authorization, "Bearer tok-2");
});

test("an account without Event Streams falls back to polling, host-wide, after one refusal", async (t) => {
	const cacheDir = await mkdtemp(join(tmpdir(), "pi-statusline-events-"));
	t.after(() => rm(cacheDir, { recursive: true, force: true }));
	const gh = fakeGh();
	gh.refuseWith("gh: Event subscriptions are not enabled for this account (HTTP 403)");
	const server = fakeServer();
	const first = streams(cacheDir, gh, server);
	t.after(() => first.instance.dispose());

	first.instance.watch([PR_URL, "https://github.com/hank-warren/pi-extensions/pull/11"]);
	await eventually(() => gh.subscribes.length >= 1);
	let marker: { unavailableUntil?: number } = {};
	for (let attempt = 0; attempt < 400 && marker.unavailableUntil === undefined; attempt++) {
		marker = JSON.parse(await readFile(join(cacheDir, "events.json"), "utf8").catch(() => "{}"));
		if (marker.unavailableUntil === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.ok((marker.unavailableUntil ?? 0) > Date.now(), "the refusal is recorded for the host");
	const refused = gh.subscribes.length;
	first.instance.watch([PR_URL]);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(gh.subscribes.length, refused, "this process stops asking");
	assert.equal(first.instance.isLive(PR_URL), false);

	// A sibling process reads the marker instead of asking.
	const second = streams(cacheDir, gh, server);
	t.after(() => second.instance.dispose());
	second.instance.watch([PR_URL]);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(gh.subscribes.length, refused, "a sibling never asks either");
	assert.equal(server.connections.length, 0);
});

test("a 403 on one stream rests that PR without switching streams off for the host", async (t) => {
	const cacheDir = await mkdtemp(join(tmpdir(), "pi-statusline-events-"));
	t.after(() => rm(cacheDir, { recursive: true, force: true }));
	const gh = fakeGh();
	const server = fakeServer();
	const rests: number[] = [];
	const instance = new PullRequestEventStreams({
		exec: gh.exec,
		fetch: server.fetch,
		cacheDir,
		onEvent: () => {},
		random: () => 0.5,
		sleep: async (ms) => {
			rests.push(ms);
		},
	});
	t.after(() => instance.dispose());

	server.statuses.push(403);
	instance.watch([PR_URL]);
	await eventually(() => instance.isLive(PR_URL));
	assert.deepEqual(rests, [EVENT_REFUSED_RETRY_MS]);
	await assert.rejects(readFile(join(cacheDir, "events.json"), "utf8"), "no host-wide marker is written");
});

test("one process streams at most EVENT_MAX_STREAMS PRs", async (t) => {
	const cacheDir = await mkdtemp(join(tmpdir(), "pi-statusline-events-"));
	t.after(() => rm(cacheDir, { recursive: true, force: true }));
	const gh = fakeGh();
	const server = fakeServer();
	const { instance } = streams(cacheDir, gh, server);
	t.after(() => instance.dispose());
	const urls = Array.from({ length: EVENT_MAX_STREAMS + 5 }, (_, index) => `https://github.com/o/r/pull/${index + 1}`);
	instance.watch(urls);
	await eventually(() => server.connections.length === EVENT_MAX_STREAMS);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(gh.subscribes.length, EVENT_MAX_STREAMS);
});
