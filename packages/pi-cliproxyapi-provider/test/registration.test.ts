import test from "node:test";
import assert from "node:assert/strict";
import { anthropicBaseUrl, buildProviderRegistration } from "../src/registration.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { ProviderModelConfigLike } from "../src/types.ts";

test("uses environment API key placeholder when auth is required", () => {
  const registration = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: true,
    authHeader: true,
    headers: { "User-Agent": "pi" },
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, [{
    id: "openai/gpt-test",
    name: "GPT Test",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
    compat: { supportsDeveloperRole: true, supportsStrictMode: true },
  }]);

  assert.equal(registration.providerName, "cpa");
  assert.equal(registration.config.apiKey, "$CLIPROXYAPI_API_KEY");
  assert.equal(registration.config.authHeader, true);
  assert.deepEqual((registration.config.models[0] as ProviderModelConfigLike).compat, {
    supportsDeveloperRole: true,
    supportsStrictMode: false,
    sendSessionAffinityHeaders: true,
  });
  assert.equal(registration.config.oauth, undefined);
});

test("pi gets the command or variable that the config names for the key", () => {
  const base = { ...DEFAULT_CONFIG, apiKey: "!jq -r .cpa keys.json" };
  assert.equal(buildProviderRegistration(base, []).config.apiKey, "!jq -r .cpa keys.json");
  assert.equal(buildProviderRegistration({ ...base, authRequired: false }, []).config.apiKey, "cliproxyapi-no-auth");
});

test("disables strict mode without changing an explicit Responses API", () => {
  const registration = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: false,
    authHeader: false,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, [{
    id: "openai/gpt-responses-test",
    name: "GPT Responses Test",
    reasoning: true,
    api: "openai-responses",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
    compat: { supportsStrictMode: true },
  }]);

  assert.deepEqual((registration.config.models[0] as ProviderModelConfigLike).compat, {
    supportsStrictMode: false,
    sendSessionAffinityHeaders: true,
  });
  assert.equal(registration.config.models?.[0]?.api, "openai-responses");
});

function registrationForModels(models: ProviderModelConfigLike[]) {
  return buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: false,
    authHeader: false,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, models);
}

function claudeModel(id: string, compat?: ProviderModelConfigLike["compat"]): ProviderModelConfigLike {
  return {
    id,
    name: id,
    reasoning: true,
    api: "anthropic-messages",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 64000,
    ...(compat ? { compat } : {}),
  };
}

test("adds the Anthropic adaptive thinking compat flag to Claude models only while enabling session affinity on all models", () => {
  const registration = registrationForModels([
    claudeModel("claude-opus-5"),
    claudeModel("0xdev/claude-sonnet-4-6"),
    { ...claudeModel("gemini-3-pro"), api: undefined },
    { ...claudeModel("not-claude-opus"), api: undefined },
  ]);

  const models = registration.config.models as ProviderModelConfigLike[];
  assert.deepEqual(models[0]?.compat, {
    supportsStrictMode: false,
    sendSessionAffinityHeaders: true,
    forceAdaptiveThinking: true,
  });
  assert.deepEqual(models[1]?.compat, {
    supportsStrictMode: false,
    sendSessionAffinityHeaders: true,
    forceAdaptiveThinking: true,
  });
  assert.deepEqual(models[2]?.compat, {
    supportsStrictMode: false,
    sendSessionAffinityHeaders: true,
  });
  assert.deepEqual(models[3]?.compat, {
    supportsStrictMode: false,
    sendSessionAffinityHeaders: true,
  });
  assert.equal(models[0]?.api, "anthropic-messages");
  // Registration never adds per-turn effort itself; it comes from pi's native profile.
  assert.equal((models[0]?.compat as Record<string, unknown>).supportsMidConvoEffort, undefined);
});

test("keeps per-turn effort that the provider model already carries", () => {
  const registration = registrationForModels([
    claudeModel("claude-opus-5-5", { supportsMidConvoEffort: true } as ProviderModelConfigLike["compat"]),
  ]);

  assert.deepEqual((registration.config.models[0] as ProviderModelConfigLike).compat, {
    supportsMidConvoEffort: true,
    supportsStrictMode: false,
    forceAdaptiveThinking: true,
    sendSessionAffinityHeaders: true,
  });
});

test("gives Claude models a base URL without the OpenAI-compatible /v1 suffix", () => {
  const registration = registrationForModels([
    claudeModel("claude-opus-5"),
    { ...claudeModel("gemini-3-pro"), api: undefined },
  ]);

  // Pi's Anthropic driver appends /v1/messages itself; reusing the provider
  // base URL verbatim would request /v1/v1/messages.
  assert.equal(registration.config.models?.[0]?.baseUrl, "http://localhost:8317");
  assert.equal(registration.config.models?.[1]?.baseUrl, undefined);
  assert.equal(registration.config.baseUrl, "http://localhost:8317/v1");
});

test("strips exactly one trailing /v1 when deriving the Anthropic base URL", () => {
  assert.equal(anthropicBaseUrl("http://localhost:8317/v1"), "http://localhost:8317");
  assert.equal(anthropicBaseUrl("http://localhost:8317/v1/"), "http://localhost:8317");
  assert.equal(anthropicBaseUrl("https://cpa.example.com/proxy/v1"), "https://cpa.example.com/proxy");
  assert.equal(anthropicBaseUrl("https://cpa.example.com/v1/v1"), "https://cpa.example.com/v1");
  assert.equal(anthropicBaseUrl("https://cpa.example.com"), "https://cpa.example.com");
});

test("preserves a pre-existing per-model compat value on Claude models", () => {
  const registration = registrationForModels([
    claudeModel("claude-opus-4-6", { supportsLongCacheRetention: true, supportsStrictMode: true }),
  ]);

  assert.deepEqual((registration.config.models[0] as ProviderModelConfigLike).compat, {
    supportsLongCacheRetention: true,
    supportsStrictMode: false,
    forceAdaptiveThinking: true,
    sendSessionAffinityHeaders: true,
  });
});

test("uses nonempty placeholder API key for no-auth mode", () => {
  const registration = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: false,
    authHeader: false,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, []);

  assert.equal(registration.config.apiKey, "cliproxyapi-no-auth");
  assert.equal(registration.config.authHeader, false);
});

test("forces Authorization header off when auth is disabled", () => {
  const registration = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: false,
    authHeader: true,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, []);

  assert.equal(registration.config.apiKey, "cliproxyapi-no-auth");
  assert.equal(registration.config.authHeader, false);
});

test("scopes provider streamSimple to openai-responses while keeping other models explicit", () => {
  const customStream = (() => {
    throw new Error("not called");
  }) as any;
  const registration = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: false,
    authHeader: false,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, [
    { ...claudeModel("gpt-6.2-sol"), api: "openai-responses" },
    claudeModel("claude-opus-5-5"),
    { ...claudeModel("deepseek-r1"), api: undefined },
  ], undefined, customStream);

  assert.equal(registration.config.api, "openai-responses");
  assert.equal(registration.config.streamSimple, customStream);
  assert.equal(registration.config.models?.[0]?.api, "openai-responses");
  assert.equal(registration.config.models?.[1]?.api, "anthropic-messages");
  assert.equal(registration.config.models?.[2]?.api, "openai-completions");
});
