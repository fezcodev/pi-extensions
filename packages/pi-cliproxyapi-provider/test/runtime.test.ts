import test from "node:test";
import assert from "node:assert/strict";
import { ProviderRuntime } from "../src/runtime.ts";
import type { CpaProviderConfig, ProviderModelConfigLike } from "../src/types.ts";

const config: CpaProviderConfig = {
  providerName: "cpa",
  baseUrl: "http://localhost:8317/v1",
  authRequired: false,
  authHeader: false,
  headers: {},
  modelsDevEnabled: true,
  metadataFallbackProvider: "openrouter",
  modelAliases: {},
  modelOverrides: {},
};

function refreshContext(overrides: Record<string, unknown> = {}): any {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async () => true,
    ...overrides,
  };
}

function snapshot(id: string, reasoning = false): any {
  const model = { id, name: id, reasoning, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384 };
  return {
    cpaModels: id ? [{ id }] : [],
    metadata: {},
    metadataSource: "builtin",
    built: { models: id ? [model] : [], imageModels: [], stats: { total: id ? 1 : 0, enriched: 0, unmatched: id ? 1 : 0, matchMethods: {}, unmatchedModelIds: id ? [id] : [] } },
  };
}

test("runtime registers cached models immediately and refreshes without reload", async () => {
  const registrations: any[] = [];
  const catalog = {
    load: async () => snapshot("cached"),
    refresh: async () => ({
      snapshot: snapshot("fresh", true),
      models: { attempted: true, updated: true, changed: true },
      metadata: { attempted: false, updated: false, changed: false },
    }),
  };
  const runtime = new ProviderRuntime({
    pi: { registerProvider: (name: string, provider: any) => registrations.push({ name, provider }) } as any,
    config,
    catalog: catalog as any,
  });

  await runtime.start();
  await runtime.refresh("models", "background");

  assert.equal(registrations.length, 2);
  assert.equal(registrations[0].provider.models[0].id, "cached");
  assert.equal(registrations[0].provider.models[0].compat.supportsStrictMode, false);
  assert.equal(registrations[1].provider.models[0].id, "fresh");
  assert.equal(registrations[1].provider.models[0].reasoning, true);
  assert.equal(registrations[1].provider.models[0].compat.supportsStrictMode, false);
});

test("runtime refreshModels re-discovers CPA models and piggybacks stale metadata when allowNetwork is true", async () => {
  const catalog = {
    load: async () => snapshot("cached"),
    current: () => undefined,
    refresh: async (target: string, mode: string, _getApiKey: any, signal?: AbortSignal) => {
      // Routine discovery: always CPA models, models.dev only once stale.
      assert.equal(target, "models-if-stale");
      assert.equal(mode, "background");
      if (signal?.aborted) throw signal.reason;
      const refreshed = snapshot("network-fresh");
      refreshed.built.models[0].api = "openai-responses";
      refreshed.built.models[0].compat = { supportsStrictMode: true };
      return {
        snapshot: refreshed,
        models: { attempted: true, updated: true, changed: true },
        metadata: { attempted: false, updated: false, changed: false },
      };
    },
  };
  const runtime = new ProviderRuntime({
    pi: { registerProvider: () => {} } as any,
    config,
    catalog: catalog as any,
  });

  const cachedModels = await runtime.refreshModels(refreshContext({ allowNetwork: false }));
  assert.equal(cachedModels[0].id, "cached");
  assert.equal(((cachedModels[0] as ProviderModelConfigLike).compat as { supportsStrictMode?: boolean })?.supportsStrictMode, false);

  const freshModels = await runtime.refreshModels(refreshContext());
  assert.equal(freshModels[0].id, "network-fresh");
  assert.equal(freshModels[0].api, "openai-responses");
  assert.equal(((freshModels[0] as ProviderModelConfigLike).compat as { supportsStrictMode?: boolean })?.supportsStrictMode, false);
});

test("runtime refreshModels lets Pi publish the returned catalog without competing registration", async () => {
  let registrations = 0;
  const catalog = {
    load: async () => snapshot("cached"),
    refresh: async () => ({
      snapshot: snapshot("gpt-5.6-codex", true),
      models: { attempted: true, updated: true, changed: true },
      metadata: { attempted: false, updated: false, changed: false },
    }),
  };
  const runtime = new ProviderRuntime({
    pi: { registerProvider: () => { registrations += 1; } } as any,
    config,
    catalog: catalog as any,
  });

  const models = await runtime.refreshModels({ allowNetwork: true } as any);

  assert.equal(models[0].id, "gpt-5.6-codex");
  assert.equal(registrations, 0);
});

test("runtime refreshModels normalizes the unavailable fallback after an empty network refresh", async () => {
  const catalog = {
    load: async () => snapshot("cached"),
    refresh: async () => ({
      snapshot: snapshot(""),
      models: { attempted: true, updated: true, changed: true },
      metadata: { attempted: false, updated: false, changed: false },
    }),
  };
  const runtime = new ProviderRuntime({
    pi: { registerProvider: () => {} } as any,
    config,
    catalog: catalog as any,
  });

  const models = await runtime.refreshModels(refreshContext());

  assert.equal(models[0].id, "login-required");
  assert.equal(((models[0] as ProviderModelConfigLike).compat as { supportsStrictMode?: boolean })?.supportsStrictMode, false);
});

test("runtime refreshModels maps context.force to manual mode and passes signal", async () => {
  let receivedMode: string | undefined;
  let receivedSignal: AbortSignal | undefined;

  const catalog = {
    load: async () => snapshot("cached"),
    refresh: async (_target: string, mode: string, _getApiKey: any, signal?: AbortSignal) => {
      receivedMode = mode;
      receivedSignal = signal;
      return {
        snapshot: snapshot("manual-fresh"),
        models: { attempted: true, updated: true, changed: true },
        metadata: { attempted: false, updated: false, changed: false },
      };
    },
  };
  const runtime = new ProviderRuntime({
    pi: { registerProvider: () => {} } as any,
    config,
    catalog: catalog as any,
  });

  const controller = new AbortController();
  const models = await runtime.refreshModels(refreshContext({ force: true, signal: controller.signal }));

  assert.equal(receivedMode, "manual");
  assert.equal(receivedSignal, controller.signal);
  assert.equal(models[0].id, "manual-fresh");
});

test("runtime refreshModels uses Pi's effective API-key credential", async () => {
  let receivedApiKey: string | undefined;
  const catalog = {
    load: async () => snapshot("cached"),
    refresh: async (_target: string, _mode: string, getApiKey: () => Promise<string | undefined>) => {
      receivedApiKey = await getApiKey();
      return {
        snapshot: snapshot("credential-fresh"),
        models: { attempted: true, updated: true, changed: true },
        metadata: { attempted: false, updated: false, changed: false },
      };
    },
  };
  const runtime = new ProviderRuntime({
    pi: { registerProvider: () => {} } as any,
    config,
    catalog: catalog as any,
  });

  await runtime.refreshModels(refreshContext({
    credential: { type: "api_key", key: "runtime-key" },
  }));

  assert.equal(receivedApiKey, "runtime-key");
});

test("runtime refreshModels leaves publication to Pi", async () => {
  const registrations: any[] = [];
  const catalog = {
    load: async () => snapshot("cached"),
    refresh: async () => ({
      snapshot: snapshot("fresh"),
      models: { attempted: true, updated: true, changed: true },
      metadata: { attempted: false, updated: false, changed: false },
    }),
  };
  const runtime = new ProviderRuntime({
    pi: { registerProvider: (...args: any[]) => registrations.push(args) } as any,
    config,
    catalog: catalog as any,
  });

  await runtime.start();
  const models = await runtime.refreshModels(refreshContext());

  assert.equal(models[0].id, "fresh");
  assert.equal(registrations.length, 1);
});

test("manual refresh re-publishes when background refreshModels diverged from startup", async () => {
  const registrations: any[] = [];
  let catalogNotifications = 0;
  let step = 0;
  const multiSnapshot = (ids: string[]): any => ({
    cpaModels: ids.map((id) => ({ id })),
    metadata: {},
    metadataSource: "builtin",
    built: {
      models: ids.map((id) => ({
        id,
        name: id,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 16384,
      })),
      imageModels: [],
      stats: { total: ids.length, enriched: 0, unmatched: ids.length, matchMethods: {}, unmatchedModelIds: ids, cpaSpecs: 0, stale: 0 },
    },
  });
  const catalog = {
    load: async () => multiSnapshot(["a"]),
    refresh: async (_target: string, mode: string) => {
      step += 1;
      const next = mode === "background" ? multiSnapshot(["a", "b"]) : multiSnapshot(["a"]);
      return {
        snapshot: next,
        models: { attempted: true, updated: true, changed: true },
        metadata: { attempted: false, updated: false, changed: false },
      };
    },
  };
  const runtime = new ProviderRuntime({
    pi: { registerProvider: (_name: string, provider: any) => registrations.push(provider) } as any,
    config,
    catalog: catalog as any,
    onCatalogUpdated: () => { catalogNotifications += 1; },
  });

  // Startup registers [a], background refreshModels adds [b], manual refresh drops [b] back to [a].
  await runtime.start();
  const liveAfterBg = await runtime.refreshModels(refreshContext());
  assert.deepEqual(liveAfterBg.map((m) => m.id), ["a", "b"]);
  await runtime.refresh("models", "manual");

  assert.equal(step, 2);
  assert.equal(registrations.length, 2, "manual refresh must publish [a] to clear stale [b] from Pi");
  assert.deepEqual(registrations[1].models.map((m: any) => m.id), ["a"]);
  assert.equal(catalogNotifications, 2);
});
