# pi-cliproxyapi-provider

> **Published fork.** This is `pi-cliproxyapi-provider` 0.15.23 (MIT, Richard Hao) as forked at
> [`hank-warren/pi-cliproxyapi-provider@3a4d021`](https://github.com/hank-warren/pi-cliproxyapi-provider/tree/3a4d021),
> six commits ahead of upstream [`0xRichardH/pi-cliproxyapi-provider`](https://github.com/0xRichardH/pi-cliproxyapi-provider):
> Anthropic Messages routing for Claude models, automatic refresh of stale models.dev metadata,
> and `xhigh`/`max` thinking levels derived from models.dev effort lists. The 4.7 MB bundled
> models.dev seed is gone; first-run metadata comes from pi's own built-in model catalog instead.
> Never install both this package and the upstream one at once, or the provider is registered twice.

`pi-cliproxyapi-provider` registers one [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) instance as a pi model provider. It discovers models from CLIProxyAPI's OpenAI-compatible `/v1/models` endpoint, takes each model's name, limits, input modalities and thinking levels from CLIProxyAPI's own model registry, and fills in cost and anything CLIProxyAPI does not publish from [models.dev](https://models.dev/). Mixed catalogs use OpenAI Completions by default, while Codex-served GPT models (every model in pi's `openai-codex` catalog, plus GPT-5.5, GPT-5.6 and GPT-6 ids the running pi does not list) use the Responses API so pi can read their usage data, Claude models use the Anthropic Messages API so signed thinking blocks and per-turn thinking effort survive a multi-turn conversation, and Gemini models on any route use the Responses API so Gemini's reasoning signatures do too. Canonical `/v1/models` owners such as `openai` select the matching provider metadata; aliases can override that selection when a proxy routes billing differently.

## Install

```bash
pi install npm:@hank-warren/pi-cliproxyapi-provider
```

Restart pi after installing, then run:

```text
/cliproxyapi config
/login cpa
/model
```

To try it without installing, from a checkout of this repository:

```bash
CLIPROXYAPI_BASE_URL=http://localhost:8317/v1 \
CLIPROXYAPI_API_KEY=your-key \
pi -ne -e ./packages/pi-cliproxyapi-provider --list-models cpa
```

## Configure

Run the interactive command:

```text
/cliproxyapi config
```

It writes global connection/auth config to:

```text
~/.pi/agent/pi-cliproxyapi-provider/config.json
```

With another agent directory (`PI_CODING_AGENT_DIR` or `--agent-dir`), the file is in that one.

Environment variables override config:

```text
CLIPROXYAPI_BASE_URL
CLIPROXYAPI_PROVIDER_NAME
CLIPROXYAPI_AUTH_REQUIRED
CLIPROXYAPI_AUTH_HEADER
CLIPROXYAPI_MODELS_DEV_ENABLED
CLIPROXYAPI_METADATA_FALLBACK_PROVIDER
```

`CLIPROXYAPI_API_KEY` supplies the credential for non-interactive runs. To take the key from elsewhere without storing it in `auth.json`, set `apiKey` in the global config to a command or a variable, such as `"apiKey": "!jq -r .cpa ~/keys.json"` or `"apiKey": "$MY_KEY"`. A key stored with `/login` wins, and the key itself is refused there. Set `CLIPROXYAPI_METADATA_FALLBACK_PROVIDER=none` to disable unresolved-model metadata fallback.

Project config supports `metadataFallbackProvider`, metadata aliases, and bounded per-model overrides. Set `metadataFallbackProvider` to `null` or `"none"` to disable fallback. Connection and auth settings such as `baseUrl`, `providerName`, `authRequired`, `authHeader`, `apiKey`, and `headers` must be set in global config or environment variables.

### GPT-5.6 / GPT-6 context window

CLIProxyAPI publishes two windows for each Codex-served GPT route: `context_window`, the route's default, and `max_context_window`, the ceiling a `max-context-length` override opens. By default the provider advertises `context_window` (`272000` for most Codex routes, `500000` for GPT-6.1 Sol, `1000000` for Devin's GPT-5.6 routes). Pi's native window, then `272000`, stand in only for a route CLIProxyAPI publishes no window for.

To opt into the full context limit, add this package-specific setting to global `~/.pi/agent/settings.json`:

```json
{
  "pi-cliproxyapi-provider": {
    "gpt56ContextWindow": "full"
  }
}
```

The same setting can be placed in project `.pi/settings.json`; project settings override global settings. Supported values are:

- `"canonical"` (default): advertise CLIProxyAPI's `context_window` for the route.
- `"full"`: advertise the route's ceiling, CLIProxyAPI's `max_context_window` (`872000` for GPT-6 on the Codex route), falling back to the models.dev limit, allowing pi to retain substantially more history before compaction.

Use `"full"` only when the selected CLIProxyAPI route and upstream account actually support that limit. Requests above `272000` input tokens also use the higher models.dev context-pricing tier where one is defined.

### Model and display configuration

Run `/cliproxyapi config` in pi's TUI to edit every package-level `settings.json` value. The tabbed panel has `Connection`, `Models`, and `Display` sections; it controls the GPT-5.6 context-window mode, per-turn Claude effort, Claude mid-conversation updates, Claude message threads, and whether the model selector shows the published strict tool-schema capability.

```json
{
  "pi-cliproxyapi-provider": {
    "gpt56ContextWindow": "canonical",
    "perTurnEffort": true,
    "midConversationUpdates": true,
    "messageThreads": false,
    "showStrictMode": false
  }
}
```

`showStrictMode` defaults to `false` because the selector stays compact for normal use. Enable it when diagnosing tool-schema behaviour; model details always show `Strict tool schema` explicitly. Saving through `/cliproxyapi config` reloads pi. Select `Connection` to open the endpoint and authentication editor.

## Authenticate

Use pi's normal API-key login flow:

```text
/login cpa
```

If you changed the provider name, use that name instead. For non-interactive runs, set:

```bash
export CLIPROXYAPI_API_KEY=your-key
```

## Commands

```text
/cliproxyapi config             # tabbed connection, model, and display configuration
/cliproxyapi config connection  # open endpoint and authentication editor
/cliproxyapi status             # show snapshots, capabilities, and enrichment counts
/cliproxyapi refresh            # refresh models and metadata, then update pi immediately
/cliproxyapi refresh models     # refresh CLIProxyAPI availability only
/cliproxyapi refresh metadata   # refresh models.dev metadata only
/cliproxyapi aliases            # show unmatched model IDs for metadata aliases
/cliproxyapi models             # inspect effective model settings and set bounded overrides
/cliproxyapi help               # show this list
/fast                           # toggle Codex service_tier: "priority" for this session
/ultrafast                      # toggle Codex service_tier: "ultrafast" for this session
```

## Thinking levels

Pi only offers the extended `xhigh` and `max` thinking levels when a model publishes a `thinkingLevelMap` that names them; without one, every reasoning model stops at `high`.

**CLIProxyAPI's effort list decides first.** Its model catalog (see [How metadata is sourced](#how-metadata-is-sourced)) lists the efforts its registry accepts for each route, and that list decides which levels pi offers: each listed level maps to itself, `none` maps to `off`, and a level CPA does not list is hidden. Two things the list cannot say come from elsewhere:

- **`off` on Claude.** CPA's catalog drops its registry's `zero_allowed` flag, so it can only say `off` by listing `none`, which it never does for Claude. Pi's native Claude definition decides instead: Opus 4.7 and 4.8 keep `off`, which CPA accepts as `thinking.type = disabled`, while Fable 5.x and Opus 5 hide it because the upstream rejects disabled thinking. A Claude model pi does not know takes `off` from the metadata, else pi's default. Every other model without `none` hides `off`.
- **`minimal` on the Codex route**, which has no such effort: pi sends `low` for it, as its native Codex definitions do, instead of hiding the level.

CPA's list is not usable in two cases, and the sources below decide instead. An empty list means the registry describes thinking by budget, or not at all. The exact list `low`/`medium`/`high`/`xhigh` is the `gpt-5.5` template's, which CPA pads onto any model its registry has no thinking data for, so it cannot be told apart from real data and is ignored.

Without a usable CPA list, the package takes the map from the metadata it already has: pi's built-in catalog publishes a finished `thinkingLevelMap` per model, and a models.dev entry that lacks one has its map derived from `reasoning_options` — each effort the provider accepts (`low` … `max`) maps to itself, and any pi level the provider does not accept maps to `null` so pi hides just that level. Claude Fable 5.x, Opus 4.7+ and Sonnet 5 therefore expose `xhigh` and `max`; Opus 4.6 exposes `max` but not `xhigh`; models described only with a thinking budget keep pi's default budget mapping.

`off` follows the same data. A `none` effort maps to it, a `toggle` option leaves it available, and a model with neither (Claude Fable 5.x) marks it `null`, because the upstream rejects `thinking.type = disabled` for those models.

Among those fallbacks, pi's own native definition wins for Claude and Codex-served GPT models. models.dev describes the public APIs, while CLIProxyAPI fronts Anthropic and the Codex backend, which pi's `anthropic` and `openai-codex` catalogs describe exactly — for example, the Codex route has no `minimal` effort (CLIProxyAPI rejects it), so pi's native maps send `low` for it. The package reads those two catalogs from the running pi at load, so a pi upgrade brings new models and capability changes without a release here. Hand-written GPT-5.5, GPT-5.6 and GPT-6 maps remain only as fallbacks for ids the running pi does not list, whether they are newer than it or a later pi dropped them. Pi's native Claude maps also expose `off` for Opus 4.7 and 4.8, which CLIProxyAPI accepts as `thinking.type = disabled`.

A model with neither a usable CPA list nor any of those sources keeps pi's non-reasoning default, which `/cliproxyapi models` can override.

### Per-turn effort (Claude and Codex GPT-6)

**Claude requires CLIProxyAPI v8.0.3 or later.** Older releases reject the per-turn directive with `messages.N.output_config: Extra inputs are not permitted`, which fails every request to these models; set `"perTurnEffort": false` (or disable it under `/cliproxyapi config` → `Models`) for them, and effort goes back to the request's top-level `output_config`.

- **Claude:** models that pi's native catalog marks with `supportsMidConvoEffort` (Opus 5, Opus 5.5, Sonnet 5.5 and Fable 5.1) publish it here when CLIProxyAPI reports them under the `anthropic` owner (excluding `devin/` routes). Changing thinking level mid-session sends a per-turn directive instead of rewriting top-level `output_config`, preserving the prompt cache and signed thinking replay.
- **Codex GPT-6:** models whose CLIProxyAPI catalog entry advertises `supports_reasoning_effort_updates: true` (pure-Codex GPT-6 routes; `devin/*` and `gpt-5.6-*` report `false`) publish `supportsMidConvoEffort` when `perTurnEffort` is enabled. Pi's Responses driver then pins top-level `reasoning.effort` and carries changes in append-only `configuration_update` input items, preserving the prompt cache across mid-session effort changes.

### Session speed tiers (`/fast`, `/ultrafast`)

`/fast` (`service_tier: "priority"`) and `/ultrafast` (`service_tier: "ultrafast"`) toggle faster Codex service tiers **for the current session only** — every new or resumed session starts standard so priority credits are never spent accidentally. Modes are mutually exclusive; running the active command again turns it off, and running the other switches directly.

Eligibility comes from CLIProxyAPI's `/v1/models?client_version=` `service_tiers` array, and `service_tier` is only injected on CPA `openai-responses` requests when the selected model advertises that tier and the payload does not already set `service_tier`. Non-Codex routes (including Claude models and separate Console-billing aliases such as `claude-opus-5-5-fast`) advertise no service tiers and are never modified. When active on the current model, TUI sessions show `fast` or `ultrafast` via pi's status bar; `/cliproxyapi models` lists each model's advertised tiers.

### Mid-conversation updates (Claude)

**Requires CLIProxyAPI v8.0.4 or later.** Earlier releases do not rewrite tool names inside `tool_addition`/`tool_removal` blocks for OAuth credentials ([router-for-me/CLIProxyAPI#6174](https://github.com/router-for-me/CLIProxyAPI/issues/6174)), so the first request after a tool change fails with "references unknown tool"; set `"midConversationUpdates": false` (or disable it under `/cliproxyapi config` → `Models`) for them.

Claude models that pi's native catalog marks with `supportsMidConvoSystemMessages` (and `supportsMidConvoToolChanges`) publish them here too, under the same `anthropic`-owner rule as per-turn effort. Pi then sends a later system-prompt change as a `role: "system"` message and a tool change as `tool_addition`/`tool_removal` blocks against deferred declarations, instead of rewriting the request's system prompt and tool list. The cached prefix survives either change. Verified through CLIProxyAPI v8.0.15 on Opus 5 and Sonnet 5.5 with an OAuth credential:

- Across a turn that removed one tool and added another, the cache read held at about 6300 tokens; the collapsed form read 0 and rewrote the whole prefix.
- The added tool was called by its own name, and CPA mapped its OAuth alias back.
- An effort switch on the same turn kept the cache too.

Models pi does not mark keep the collapsed form, where any system-prompt or tool change rewrites the cache.

### Message threads (Claude)

**Off by default.** Turn it on with `"messageThreads": true`, or under `/cliproxyapi config` → `Models`. It requires CLIProxyAPI v8.0.63 or later, which forwards the `message-threads-2026-08-12` beta and routes each continuation to the credential that created its thread; v8.0.68 or later also keeps a thread's beta profile stable across turns.

Pi turns message threads on by default only for its own `anthropic` provider on `api.anthropic.com`. With the setting on, this package publishes `supportsMessageThreads` for every Claude model pi's native catalog knows, under the same `anthropic`-owner rule as per-turn effort; `devin/` routes are excluded because Devin keeps no Anthropic thread state. Pi then sends the first request of a session with `thread: {"type": "create"}` and each later one as `thread: {"type": "continue", "previous_message_id": …}` carrying only the new messages, without the system prompt or tools. It needs a session id, so a session with cache retention `none` sends full requests.

CLIProxyAPI keeps the state that continuations need in memory. After a restart, or once a thread is evicted, it answers `404` with `error_code: "thread_not_found"`, and pi replays the whole conversation as a new thread. A proxy that rejects threads outright with a `400` turns them off for the rest of that session.

A continuation can only run on the credential that created its thread. When that credential is disabled, removed, cooling down or out of quota, released CLIProxyAPI versions answer with an ordinary `503` or `429` instead of `thread_not_found`. The main session recovers through pi's automatic retry, after one visible error; a single-shot call such as the Auto Permissions reviewer fails that review. router-for-me/CLIProxyAPI#7611 makes CLIProxyAPI answer `thread_not_found` in that case, so pi replays without an error. That is why the setting is off by default.

## Image generation

Image models in CLIProxyAPI's list (`gpt-image-*` and `grok-imagine-image*`, with or without a routing prefix) are registered as pi image models. They do not appear in `/model`; they run through [codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md#generate-images), so ask pi for an image or call one from a script:

```js
const result = await models.generateImages(
  { provider: "cpa", id: "gpt-image-2.6" },
  { input: [{ type: "text", text: "A red fox in the snow, watercolor" }] },
  { aspectRatio: "16:9" },
);
if (result.stopReason !== "stop") return result.errorMessage;
for (const block of result.output) if (block.type === "image") image(block);
```

Add image blocks to `input` to edit them or use them as references. The package posts to `/v1/images/generations`, or to `/v1/images/edits` when `input` has images. It never retries on its own, because a failed request may already have been billed.

- **GPT Image** takes any ratio from 1:3 to 3:1, and `1K`, `2K` or `4K`. The package converts them to the pixel size the API expects.
- **GPT Image through a Codex login** ignores the pixel size, the quality and the model version: ChatGPT's backend answers every `gpt-image-*` id with `gpt-image-2-codex`, at about 1.5 megapixels. It does follow a ratio stated in the prompt, so the package adds `aspectRatio` there too. `size` has no effect on this route.
- **Grok** takes `1:1`, `16:9`, `9:16`, `20:9`, `9:20`, `4:3`, `3:4`, `3:2` or `2:3`, and `1K` or `2K`. The package rejects other values, which CLIProxyAPI would silently replace.

Costs use OpenAI's token rates for GPT Image 2 and later, and the cost xAI reports for Grok.

## Metadata aliases

Aliases affect metadata only. The package still sends the original CLIProxyAPI model ID to the proxy.

A model id with a routing prefix — an account-pinned alias such as `team/gpt-6-sol`, or a provider namespace such as `devin/claude-opus-5-5` — needs no alias. When the full id matches nothing, the base id after the last `/` is matched instead, so the route gets the model's cost and capabilities while requests keep the prefix that selects the route. An alias for the full id, or for the base id, still wins.

When `/v1/models` reports a canonical owner such as `openai`, the package uses that provider's metadata even if models.dev lists the model under several providers. Noncanonical owners can embed a provider hint, so `feedmob-opencode-go` resolves to `opencode-go` when that provider publishes the model. If ownership is still unresolved, the package uses OpenRouter metadata by default when there is exactly one matching OpenRouter entry. Set `metadataFallbackProvider` to another models.dev provider ID, or to `null`/`"none"` to disable this fallback. Add an alias when CLIProxyAPI's reported owner or fallback does not match the provider whose limits and pricing apply to your setup.

Add global aliases to:

```text
~/.pi/agent/pi-cliproxyapi-provider/config.json
```

Add project aliases manually to:

```text
.pi/pi-cliproxyapi-provider/config.json
```

Project config reads `metadataFallbackProvider`, `modelAliases`, and `modelOverrides`; other fields are ignored.

```json
{
  "metadataFallbackProvider": "openrouter",
  "modelAliases": {
    "claude-opus-4-6-thinking": "anthropic/claude-opus-4-6",
    "gpt-5.6-sol": "openai/gpt-5.6-sol"
  },
  "modelOverrides": {
    "gpt-5.6-sol": {
      "contextWindow": 512000,
      "maxTokens": 32768
    }
  }
}
```

## Model inspector and overrides

Run `/cliproxyapi models` in pi's TUI to inspect the models in the current CPA snapshot. The selector shows the effective API, reasoning mode, and context window. The detail view also shows input modalities, cost, thinking levels, and the compatibility values that pi will publish.

Only `reasoning`, `contextWindow`, and `maxTokens` are editable. Values are constrained to safe presets; choose `auto` to remove an override and restore the derived value after reload. API routing and compatibility stay provider-owned: Codex-served GPT and Gemini models remain on `openai-responses` and Claude models on `anthropic-messages`, while the CLIProxyAPI workaround publishes `supportsStrictMode: false`.

For CPA Responses requests, the extension also applies the Codex-compatible function-tool wire contract used by `pi-codex-conversion`: each function tool explicitly carries `strict: null`. This preserves optional tool arguments such as `interactive_shell.listBackground` without replacing CPA authentication, transport, discovery, or streaming with the ChatGPT-backed `openai-codex-responses` provider.

## Snapshots and startup

```text
CPA /v1/models:      local snapshot at startup, then a background refresh on every model discovery
CPA model specs:     fetched alongside each discovery (/v1/models?client_version=); a failure keeps the previous specs
models.dev metadata: persistent local snapshot, re-fetched in the background once it is a week old
first-run seed:      pi's own built-in model catalog, read in-process, no file and no network
```

Snapshots live under:

```text
~/.cache/pi-cliproxyapi-provider/
```

Startup registers the provider immediately from the last-known-good local snapshots and never fetches anything itself. With no metadata snapshot on disk it seeds from pi's built-in catalog, so a cold start already has real costs, context windows and thinking levels for the Anthropic, OpenAI, Codex, xAI, Google and OpenRouter models CLIProxyAPI usually fronts. On a first run with no CPA snapshot, pi registers a placeholder until background discovery succeeds.

Every model discovery pi triggers (startup, opening `/model`) re-checks CLIProxyAPI's model list, and **piggybacks a models.dev fetch when the metadata snapshot is stale**: either it is still the built-in seed, or the cached fetch is more than seven days old. That is what keeps a newly listed model from rendering with pi's bare fallback metadata (16384 output tokens, text only, zero cost) until someone notices. A fresh snapshot is never re-fetched on its own, so the ~7 MB download stays rare. `/cliproxyapi status` flags a stale snapshot; `/cliproxyapi refresh metadata` forces the fetch now.

So the seed is a floor, never a ceiling: the first successful models.dev fetch writes a cache snapshot that **supersedes it entirely**, and from then on the seed is not consulted again unless that cache is deleted or turns out to be a legacy one without source-provider identity. `/cliproxyapi status` names the current source — `builtin (pi catalog generated <age>)` before the first fetch, `cache, <age>` after it.

Manual refreshes update the running provider immediately and replace the CPA snapshot cleanly (dropping any stale entries); `/reload` is not required. Background refreshes retain individually missing models as stale for 7 days so a transient upstream blip does not prune valid models from `/model`. Failed refreshes retain the last-known-good data independently for each source — a models.dev outage never blocks CLIProxyAPI model discovery.

## How metadata is sourced

This section summarises the fork's architecture decision record ("Use CLIProxyAPI for discovery and models.dev for metadata"), which is not shipped as a separate file.

CLIProxyAPI is the only source of *availability*: the package discovers models from `GET <baseUrl>/models` and never asks for Management API access, so no powerful management key is needed and the proxy stays the source of truth for what exists. Trusting that endpoint alone is not enough — it returns ids and owners and nothing else — so everything pi needs (context window, output limit, reasoning flag, image support, cost, thinking levels) is enriched from a metadata catalog keyed by `<provider>/<model-id>`. Downloading that catalog at install time was rejected in the same decision: install-time fetches are brittle and go stale in place.

**Limits come from CLIProxyAPI first.** Its OpenAI-shaped `/v1/models` strips each entry to `id`, `object`, `created` and `owned_by`, but the same API key can read the catalog CLIProxyAPI builds for the Codex CLI (`/v1/models?client_version=`), which carries its registry's context window, output limit, effort levels, input modalities and display name — including the entries of a custom `models.catalog` and of provider namespaces such as Devin, whose limits differ from the bare model's. CLIProxyAPI is the proxy that accepts or rejects the request, so **everything it publishes wins**: display name, context window, output limit, input modalities and effort levels. Pi's `max_tokens` then matches what the route allows (`devin/claude-opus-5-5`: 64000, not Anthropic's 128000), and a route CPA serves as text-only is not offered images. That catalog clones a Codex template per model and overlays what the registry knows, so a field the registry lacks keeps template filler. An entry is used only when it carries `max_tokens`, which comes from the registry alone. Its effort levels are used unless they are empty or the template filler (see [Thinking levels](#thinking-levels)). A server that is not CLIProxyAPI ignores the query and returns the plain list, which yields no specs. The catalog is ~2.5 MB uncompressed, so it gets the metadata fetch's time budget rather than discovery's 2 s, and its failure never fails discovery.

Two catalogs fill in what CPA does not publish — cost always, and names, modalities and thinking for models CPA's catalog leaves out or describes only with filler — in this order:

1. **A cached models.dev snapshot** under `~/.cache/pi-cliproxyapi-provider/`, when one exists and carries source-provider identity. models.dev's *provider* catalog is used rather than its lab-level one, so provider-specific prices and context-pricing tiers are available. This is the freshness layer: a model listed on models.dev before pi's next release shows up here first.
2. **Pi's built-in model catalog**, read through `@earendil-works/pi-ai`'s `providers/all` subpath, as the first-run seed — replacing the 4.7 MB `data/models-dev-fallback.json` file upstream ships. It is pure static data (no credential, no network, no file of ours), regenerated from models.dev on every pi release, so it can never be older than the pi you are running, and it already carries each model's finished `thinkingLevelMap` — which models.dev does not publish at all. Six providers are seeded: `anthropic`, `openai`, `openai-codex`, `xai`, `google`, `openrouter`. `openai-codex` entries are also registered under `openai/` when that key is free, so CLIProxyAPI's `owned_by: openai` matches the Codex-only ids. Any non-`cache` snapshot counts as stale, so the first model discovery still upgrades it to a live models.dev fetch.

On a pi whose `@earendil-works/pi-ai` does not export `providers/all` — an older release, or a future one that renames it — the read fails soft: the seed is empty, one warning is logged, and every model renders with pi's bare defaults until that first models.dev fetch lands, exactly as it would with no seed at all. Nothing else changes, and upgrading pi closes the gap.

Matching a CLIProxyAPI model id to a catalog entry is identity-first: an explicit alias wins, then an exact id, then a canonical `owned_by` such as `openai`, compared punctuation-insensitively within that owner's provider (Devin's `gpt-5-6-sol` → `openai/gpt-5.6-sol`; CLIProxyAPI's `moonshot` and `zhipu` owners map to `moonshotai` and `zhipuai`), then a provider hint embedded in a noncanonical owner (`feedmob-opencode-go` → `opencode-go`, while `ken-team-litellm` implies no upstream), then a unique normalized suffix. Only if all of that is unresolved does the configured `metadataFallbackProvider` apply, and only when that provider has exactly one normalized match. A prefixed id that still matches nothing is retried as its base id. A models.dev limit of `0` (media models) counts as unknown. Legacy flat caches without source-provider identity are ignored in favour of the seed until a refresh replaces them. Aliases are metadata-only: the registered pi model keeps the original CLIProxyAPI id so requests still route through the proxy correctly.

API routing follows from the same decision. The provider defaults to OpenAI Completions for its mixed catalog; Codex-served GPT models (pi's `openai-codex` catalog, falling back to the GPT-5.5/GPT-5.6/GPT-6 id patterns) take a model-level Responses override because pi's token and cost accounting needs their Responses usage shape; and Claude models take an Anthropic Messages override because CLIProxyAPI proxies Anthropic upstreams at `/v1/messages` with signed thinking blocks intact, while the Chat Completions shape can represent neither those signatures nor per-turn thinking effort — so Claude routed through it loses reasoning continuity across a multi-turn tool loop. Those models also publish `forceAdaptiveThinking`, matching pi's native Claude definitions. Every registered model publishes `sendSessionAffinityHeaders`, so pi sends session-affinity headers on every turn and CLIProxyAPI pins credential affinity, session continuity and date reminders to the pi session instead of hashing message contents or thread deltas. Gemini models (any id whose base starts with `gemini-`, on any route: Devin's `devin/gemini-*`, Antigravity, AI Studio, Vertex) take a Responses override for the same reason as Claude. Gemini signs its reasoning and expects the signature back alongside later tool calls. CLIProxyAPI returns it as a Responses reasoning item's `encrypted_content`, which pi replays, but its Chat Completions output has no field for it; on that path a Devin Gemini conversation reaches a state where every turn completes with billed output and no content. A session that already reached that state stays broken after the switch, because its history holds no signatures to send. Both initial registration and dynamic refreshes publish the same materialised model definitions.

## Attribution

Forked from [`0xRichardH/pi-cliproxyapi-provider`](https://github.com/0xRichardH/pi-cliproxyapi-provider) (MIT, Copyright (c) 2026 Richard Hao). See [LICENSE](LICENSE).
