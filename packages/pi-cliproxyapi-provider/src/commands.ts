import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, loadConfig, globalConfigPath, readConfigFile, writeConfigFile, type ConfigLayer } from "./config.ts";
import type { ProviderCatalog, CatalogSnapshot, RefreshTarget, SourceRefreshResult } from "./catalog.ts";
import type { ProviderRuntime } from "./runtime.ts";
import { openModelInspector, openProviderConfig } from "./model-ui.ts";
import type { ServiceTierController } from "./service-tier.ts";
import { loadProviderSettings } from "./settings.ts";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatStatusFailure(config: ReturnType<typeof loadConfig>, error: unknown): string {
  return [
    `CLIProxyAPI status failed: ${errorText(error)}`,
    `Provider: ${config.providerName}`,
    `Base URL: ${config.baseUrl}`,
    `Auth required: ${config.authRequired ? "yes" : "no"}`,
    "",
    "Run /cliproxyapi config to set the CLIProxyAPI base URL.",
    `If you just ran /login ${config.providerName}, run /cliproxyapi refresh models.`,
  ].join("\n");
}

function redactConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactConfig);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    const isSecretLike = /authorization|api[-_]?key|token|secret|cookie/i.test(key);
    return [key, isSecretLike ? "<redacted>" : redactConfig(entry)];
  }));
}

function age(timestamp?: number): string {
  if (timestamp === undefined) return "missing";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

/**
 * The status line for the metadata snapshot. The built-in seed's timestamp is
 * pi's catalog generation date rather than a fetch of our own, so it is labelled
 * as such instead of reading like a stale download.
 */
export function metadataStatusLine(
  snapshot: Pick<CatalogSnapshot, "metadataSource" | "metadataUpdatedAt">,
  metadataStale = false,
): string {
  const detail = !snapshot.metadataUpdatedAt
    ? ""
    : snapshot.metadataSource === "builtin"
      ? ` (pi catalog generated ${age(snapshot.metadataUpdatedAt)})`
      : `, ${age(snapshot.metadataUpdatedAt)}`;
  const stale = metadataStale ? " (stale; refreshes on next model discovery)" : "";
  return `models.dev metadata: ${snapshot.metadataSource}${detail}${stale}`;
}

function capabilityCount(snapshot: CatalogSnapshot, key: "reasoning" | "image"): number {
  return snapshot.built.models.filter((model) => key === "reasoning" ? model.reasoning : model.input.includes("image")).length;
}

export async function runConfig(ctx: ExtensionCommandContext): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/cliproxyapi config connection requires an interactive UI.", "warning");
    return;
  }

  let current = DEFAULT_CONFIG;
  try {
    current = loadConfig(ctx.cwd);
  } catch (error) {
    ctx.ui.notify(`Existing CLIProxyAPI config is invalid; using defaults for repair: ${errorText(error)}`, "warning");
  }

  const path = globalConfigPath();
  let existing: ConfigLayer | undefined;
  try {
    existing = readConfigFile(path);
  } catch (error) {
    ctx.ui.notify(`Existing global CLIProxyAPI config is invalid and will be replaced if you save: ${errorText(error)}`, "warning");
  }
  const defaults = existing ?? current;

  if (existing) ctx.ui.notify(`Editing existing global config at ${path}:\n${JSON.stringify(redactConfig(existing), null, 2)}`, "info");

  const providerNameInput = await ctx.ui.input(`Provider name (leave blank to keep: ${defaults.providerName})`, `leave blank to keep ${defaults.providerName}`);
  if (providerNameInput === undefined) return;
  const baseUrlInput = await ctx.ui.input(`CLIProxyAPI base URL (leave blank to keep: ${defaults.baseUrl})`, `leave blank to keep ${defaults.baseUrl}`);
  if (baseUrlInput === undefined) return;
  const authRequired = await ctx.ui.confirm(
    `Require /login credentials? (current: ${defaults.authRequired ? "yes" : "no"})`,
    "Choose yes unless this CLIProxyAPI instance accepts unauthenticated requests.",
  );
  const authHeader = authRequired
    ? await ctx.ui.confirm(
        `Send Authorization bearer header? (current: ${defaults.authHeader ? "yes" : "no"})`,
        "Choose yes for CLIProxyAPI API keys.",
      )
    : false;

  writeConfigFile(path, {
    ...existing,
    providerName: providerNameInput || defaults.providerName,
    baseUrl: baseUrlInput || defaults.baseUrl,
    authRequired,
    authHeader,
  });
  ctx.ui.notify(`Saved CLIProxyAPI config to ${path}. Reloading pi to apply connection changes...`, "info");
  await ctx.reload();
}

function statusText(
  config: ReturnType<typeof loadConfig>,
  snapshot: CatalogSnapshot,
  metadataStale = false,
  serviceTier?: ServiceTierController,
): string {
  const staleSuffix = snapshot.built.stats.stale > 0 ? `, ${snapshot.built.stats.stale} stale` : "";
  const activeTier = serviceTier?.getTier();
  return [
    `CLIProxyAPI provider: ${config.providerName}`,
    `Base URL: ${config.baseUrl}`,
    `Auth required: ${config.authRequired ? "yes" : "no"}`,
    `Models: ${snapshot.built.stats.total} (${snapshot.built.stats.enriched} enriched, ${snapshot.built.stats.unmatched} unmatched, ${snapshot.built.stats.cpaSpecs} with CPA limits${staleSuffix})`,
    `Reasoning models: ${capabilityCount(snapshot, "reasoning")}`,
    `Image-capable models: ${capabilityCount(snapshot, "image")}`,
    `Image generation models: ${snapshot.built.imageModels.length} (codemode models.generateImages)`,
    `CPA snapshot: ${age(snapshot.cpaUpdatedAt)}`,
    metadataStatusLine(snapshot, metadataStale),
    `GPT-5.6 context window: ${snapshot.gpt56ContextWindow === "full" ? "full (CPA max_context_window, else models.dev)" : "canonical (CPA context_window, else 272000)"}`,
    `Per-turn effort: ${snapshot.perTurnEffort ? "enabled (Claude v8.0.3+, Codex GPT-6)" : "disabled"}`,
    `Claude mid-conversation updates: ${snapshot.midConversationUpdates ? "enabled (needs CLIProxyAPI v8.0.4+)" : "disabled"}`,
    `Claude message threads: ${snapshot.messageThreads ? "enabled (needs CLIProxyAPI v8.0.63+)" : "disabled"}`,
    `Session speed tier: ${activeTier ?? "off"} (/fast, /ultrafast)`,
  ].join("\n");
}

function refreshPart(label: string, result: SourceRefreshResult): string {
  if (!result.attempted) return `${label}: not requested`;
  if (result.error) return `${label}: failed (${errorText(result.error)}); retained previous snapshot`;
  const specs = result.specError ? `; CPA model specs failed (${errorText(result.specError)}), kept previous limits` : "";
  const stale = result.retainedStaleCount ? `; ${result.retainedStaleCount} stale retained` : "";
  return `${label}: ${result.changed ? "updated" : "unchanged"}${specs}${stale}`;
}

function parseRefreshTarget(value: string | undefined): RefreshTarget | undefined {
  if (!value || value === "all") return "all";
  if (value === "models") return "models";
  if (value === "metadata") return "metadata";
  return undefined;
}

const CLIPROXYAPI_HELP = [
  "CLIProxyAPI provider commands:",
  "  /cliproxyapi status            Show provider and model-catalog status",
  "  /cliproxyapi refresh           Refresh CPA models and models.dev metadata",
  "  /cliproxyapi refresh models    Refresh CPA models only",
  "  /cliproxyapi refresh metadata  Refresh models.dev metadata only",
  "  /cliproxyapi aliases           Show unmatched model IDs for alias configuration",
  "  /cliproxyapi models            Inspect models and set bounded overrides",
  "  /cliproxyapi config            Configure model behavior and display",
  "  /cliproxyapi config connection Configure provider endpoint and auth",
  "  /cliproxyapi help              Show this help",
  "  /fast, /ultrafast              Toggle Codex service_tier for this session",
].join("\n");

export function cliproxyapiArgumentCompletions(prefix: string): Array<{ value: string; label: string }> {
  return ["config", "config connection", "status", "refresh", "refresh models", "refresh metadata", "aliases", "models", "help"]
    .filter((item) => item.startsWith(prefix))
    .map((value) => ({ value, label: value }));
}

export function registerCliproxyapiCommand(
  pi: ExtensionAPI,
  runtime?: ProviderRuntime,
  catalog?: ProviderCatalog,
  serviceTier?: ServiceTierController,
): void {
  pi.registerCommand("cliproxyapi", {
    description: "Configure, refresh, and inspect the CLIProxyAPI provider.",
    getArgumentCompletions(prefix) {
      return cliproxyapiArgumentCompletions(prefix);
    },
    async handler(args, ctx) {
      const commandArgs = args.trim();
      const [subcommand, option] = commandArgs ? commandArgs.split(/\s+/) : ["help"];
      if (subcommand === "help") {
        ctx.ui.notify(CLIPROXYAPI_HELP, "info");
        return;
      }
      if (subcommand === "config") {
        if (option === "connection") return runConfig(ctx);
        if (option) {
          ctx.ui.notify("Usage: /cliproxyapi config [connection]", "warning");
          return;
        }
        const action = await openProviderConfig(ctx, loadProviderSettings(ctx.cwd), loadConfig(ctx.cwd));
        if (action === "connection") return runConfig(ctx);
        return;
      }
      if (!["status", "refresh", "aliases", "models"].includes(subcommand)) {
        ctx.ui.notify(`${CLIPROXYAPI_HELP}\n\nUnknown command: ${subcommand}`, "warning");
        return;
      }
      if (!runtime || !catalog) {
        ctx.ui.notify("CLIProxyAPI provider is unavailable. Run /cliproxyapi config and reload pi.", "error");
        return;
      }
      const config = loadConfig(ctx.cwd);
      if (subcommand === "status") {
        const snapshot = catalog.current() ?? await catalog.load();
        ctx.ui.notify(statusText(config, snapshot, catalog.metadataIsStale(snapshot), serviceTier), "info");
        return;
      }
      if (subcommand === "refresh") {
        const target = parseRefreshTarget(option);
        if (!target) {
          ctx.ui.notify("Usage: /cliproxyapi refresh [models|metadata]", "warning");
          return;
        }
        const getDiscoveryApiKey = target === "metadata"
          ? undefined
          : () => ctx.modelRegistry.getApiKeyForProvider(config.providerName);
        const result = await runtime.refresh(target, "manual", getDiscoveryApiKey);
        serviceTier?.syncStatus(ctx, config.providerName);
        const level = result.models.error || result.metadata.error ? "warning" : "info";
        ctx.ui.notify([
          "CLIProxyAPI provider refresh complete.",
          refreshPart("CPA models", result.models),
          refreshPart("models.dev metadata", result.metadata),
          `Registered: ${result.snapshot.built.stats.total} models, ${result.snapshot.built.stats.enriched} enriched, ${result.snapshot.built.stats.unmatched} unmatched.`,
        ].join("\n"), level);
        return;
      }
      if (subcommand === "aliases") {
        const snapshot = catalog.current() ?? await catalog.load();
        const sample = snapshot.built.stats.unmatchedModelIds.slice(0, 30);
        const body = sample.length === 0
          ? "All CPA models matched models.dev metadata."
          : `Unmatched CPA models (${snapshot.built.stats.unmatched}):\n${sample.map((id) => `  "${id}": "<models.dev-id>"`).join("\n")}`;
        ctx.ui.notify(body, snapshot.built.stats.unmatched ? "warning" : "info");
        return;
      }
      if (subcommand === "models") {
        await openModelInspector(ctx, catalog, config.modelOverrides, loadProviderSettings(ctx.cwd).showStrictMode);
        return;
      }
    },
  });
}
