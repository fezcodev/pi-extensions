import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { getDiscoveryApiKey } from "./auth.ts";
import { ProviderCatalog, type CatalogRefreshResult, type CatalogSnapshot, type RefreshTarget } from "./catalog.ts";
import { buildUnavailableProviderModels } from "./provider.ts";
import { buildProviderRegistration, normalizeProviderModels, type CpaPublishedModel } from "./registration.ts";
import type { CpaProviderConfig, ProviderModelConfigLike } from "./types.ts";

export interface ProviderRuntimeOptions {
  pi: ExtensionAPI;
  config: CpaProviderConfig;
  catalog: ProviderCatalog;
  streamSimple?: ProviderConfig["streamSimple"];
  onCatalogUpdated?: () => void;
}

function chatModels(snapshot: CatalogSnapshot): ProviderModelConfigLike[] {
  return snapshot.built.models.length > 0 ? snapshot.built.models : buildUnavailableProviderModels();
}

function fingerprintOf(snapshot: CatalogSnapshot): string {
  return JSON.stringify([chatModels(snapshot), snapshot.built.imageModels]);
}

export class ProviderRuntime {
  private registeredFingerprint?: string;
  private readonly options: ProviderRuntimeOptions;

  constructor(options: ProviderRuntimeOptions) {
    this.options = options;
  }

  async start(): Promise<CatalogSnapshot> {
    const snapshot = await this.options.catalog.load();
    this.register(snapshot, true);
    return snapshot;
  }

  async refresh(
    target: RefreshTarget = "all",
    mode: "background" | "manual" = "manual",
    getDiscoveryApiKey?: () => Promise<string | undefined>,
  ): Promise<CatalogRefreshResult> {
    const result = await this.options.catalog.refresh(target, mode, getDiscoveryApiKey);
    if (result.models.updated || result.metadata.updated) {
      this.register(result.snapshot, mode === "manual");
      this.options.onCatalogUpdated?.();
    }
    return result;
  }

  async refreshModels(context: RefreshModelsContext): Promise<CpaPublishedModel[]> {
    if (!context.allowNetwork) {
      // Pi issues several offline refreshes during startup (one per provider
      // registration, one after services are created). The snapshot built at
      // start() is already current; re-reading a ~7 MB models.dev cache from
      // disk for each one is pure startup cost.
      const snapshot = this.options.catalog.current() ?? await this.options.catalog.load();
      return this.publishedModels(snapshot);
    }
    const mode = context.force ? "manual" : "background";
    const credential = context.credential;
    const keyFn: () => Promise<string | undefined> = credential?.type === "api_key"
      ? async () => credential.key
      : () => getDiscoveryApiKey(this.options.config.providerName);
    // Pi calls this at startup and whenever the model selector opens. CPA's
    // model list is always re-discovered; models.dev metadata is re-fetched
    // only once it has gone stale, so a newly listed model stops rendering
    // with fallback metadata without anyone running a manual refresh.
    const result = await this.options.catalog.refresh("models-if-stale", mode, keyFn, context.signal);
    // Pi publishes refreshModels' return value synchronously. Record its
    // fingerprint so a later manual refresh returning to the startup catalog
    // still detects the diff against what Pi currently holds.
    this.registeredFingerprint = fingerprintOf(result.snapshot);
    this.options.onCatalogUpdated?.();
    return this.publishedModels(result.snapshot);
  }

  private publishedModels(snapshot: CatalogSnapshot): CpaPublishedModel[] {
    return [...normalizeProviderModels(chatModels(snapshot), this.options.config.baseUrl), ...snapshot.built.imageModels];
  }

  private register(snapshot: CatalogSnapshot, force: boolean): void {
    const fingerprint = fingerprintOf(snapshot);
    if (!force && fingerprint === this.registeredFingerprint) return;
    const registration = buildProviderRegistration(
      this.options.config,
      chatModels(snapshot),
      (ctx) => this.refreshModels(ctx),
      this.options.streamSimple,
      snapshot.built.imageModels,
    );
    this.options.pi.registerProvider(registration.providerName, registration.config);
    this.registeredFingerprint = fingerprint;
  }
}
