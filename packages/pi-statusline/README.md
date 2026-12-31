# pi-statusline

Replaces Pi's default footer with a compact statusline:

```text
gpt-5.6-sol | pi-extensions:main* ⇡2⇣1 | 40k/1.0m |  97·54  80
⑂ pi-extensions:feature/statusline* ⇣2 #7 ● | infra:fix/alerts #168 ✓
019fafa7-29c0-7e99-9f82-5794d5721848
```

## What it shows

- **Line 1** — active model ID, optionally its thinking level and provider, current directory basename and Git branch, current context usage/window, subscription usage headroom (see below), and any [custom items](#custom-items) you configure. A yellow `*` marks a dirty checkout, and `⇡N`/`⇣N` show how many commits it is ahead of and behind its locally known upstream ref — both read from the same `git status` call, with no fetch. A worktree created from `origin/main` tracks `origin/main` until its first `git push -u`, so until then `⇡N` counts commits not yet on main. Unknown context usage is rendered as `?/<window>` until Pi can provide an estimate. Exceptional prompt-cache hits trigger the celebration described below.
- **Worktree line** — when the session works in or sends tool calls into linked worktrees, one line shows the same branch/dirty/ahead/behind state for each worktree plus its associated PR number, underlined and clickable when the terminal supports hyperlinks, and the PR's CI state: `✓` passed, `✗` failed, `●` running. A PR without checks shows no mark.
- **Final line** — the full Pi session ID.

Colors come from a selectable [theme](#themes), with context warning thresholds. Every element can be turned off from [`/statusline`](#statusline).

When the full worktree line won't fit, it stays flat with ` | ` separators and drops branch names in favor of clickable PR or GitHub Stack links (`repo:#PR ✓` or `repo:stack #N ✓`), prioritizing failing (`✗`) and running (`●`) checks, then other PRs/stacks, then plain branches — ordered by most recent touch within each tier. Plain branches strip common prefixes such as `feature/` and `fix/`. If checkout names collide, the row adds enough parent directories to distinguish them (for example, `one/api` and `two/api`).

```text
⑂ rel:#893 ✗ | infra:#720 ● | infra:#719* ⇡2 ✓ | mre:#33699 ✓ | freeuse:freeuse-browser
```

If that's still too wide, ahead/behind counts drop before hiding any entry; remaining overflow drops whole items from the right (never splitting an OSC 8 link) and summarizes what's hidden by state (for example `| +7 ✓ · 2 branches`). The full layout returns automatically when it fits.

When a tracked worktree or the current checkout is on a branch tracked by [`gh stack`](https://github.com/github/gh-stack) (`.git/gh-stack`), all active layers share one PR lookup, collapse into a single `repo:stack #N` entry with rolled-up CI status (`✗` > `●` > `✓`), and stay visible until every layer merges. Local unsubmitted stacks keep the branch name with a `[position/total]` tag.

## `/statusline`

`/statusline clear` clears the worktree and PR line on the current session branch, including the automatically detected worktree. It survives reload and resume. Targeting a worktree again in a tool call brings it back. This doesn't change Git, GitHub, the current directory on line 1, settings, or other sessions.

`/statusline` opens a `/settings`-style menu (TUI mode only) for configuring the footer. Changes apply live and persist immediately:

- **Theme** — the color palette, cycled with Enter or Space. See [Themes](#themes).
- **Cache celebration** — `off` or one of five badge animations, cycled with Enter or Space and previewed live in the statusline below. See [Animation styles](#animation-styles).
- **Custom item list** — below the alias row: enables or disables each configured item, shows what it is currently doing, and **Add custom item…** hands the job to the agent. A **Custom items** `on`/`off` row for the whole segment appears once at least one item is configured. See [Custom items](#custom-items).
- **Model**, **Thinking level**, **Provider**, **Directory & git**, **Context**, **Subscription usage**, **Worktree line**, **Session ID line** — `on`/`off`, cycled with Enter or Space. **Thinking level** starts `off`; it renders the active level (`high`, `medium`, …, or `thinking off` — spelled out, as Pi's own footer does) between the model and the provider, repaints the moment the level changes (the cycle keybinding, Shift+Tab by default, `/model`, or an extension calling `pi.setThinkingLevel()`), and is absent for a model that cannot reason. **Provider** also starts `off`; it shows the provider id exactly as Pi reports it, so a [pi-multi-login](../pi-multi-login) alias renders as `anthropic-team` and names the login actually spending — something a model id like `claude-opus-5` never carries. With no model, or a model reporting no provider, the segment is simply absent. Disabled segments are dropped from line 1 without leaving a stray ` | ` separator; hiding the worktree line also stops its `git`/`gh` polling, and hiding usage stops the usage poller. With every element off the footer collapses to a single blank row.
- **PR event streams** — `on` by default. Follows open PRs over [GitHub Event Streams](#event-streams) instead of polling them, for accounts GitHub has admitted to the preview; other accounts keep polling. `off` polls every PR as before.
- **Worktree root** — the directory whose immediate children are tracked as session worktrees (default `~/repos/worktrees`). `~` and `$HOME` are expanded; a relative path is rejected and the previous value kept.
- **Repo aliases** — short display names for repositories on the worktree line. Enter edits the selected `repo → alias` pair, `d` deletes it, and `Add alias…` creates one from a `repo=alias` line.

Settings live in a single global file, `~/.pi/agent/statusline-settings.json`, written atomically. Only values differing from the defaults are stored, unknown keys from a newer version are preserved, and a missing or malformed file simply yields defaults.

Saves are per-key rather than whole-file: a change writes only the fields it actually touched over whatever is on disk at that moment. Sessions load settings once at startup, so a whole-file write would let a session that started hours ago revert edits it never saw — including hand edits and changes made in another session. Opening `/statusline` also re-reads the file first, so the menu always edits current state. Two sessions changing the *same* field are still last-writer-wins; everything else merges.

### Adding a setting

A setting is persisted, validated, diffed, and rendered in separate places, so add it to all of them:

1. `StatuslineSettings` in `settings.ts` — plus `BOOLEAN_SETTING_KEYS` if it is a toggle.
2. `defaultSettings()`.
3. `normalizeSettings()` — the `known` key set, and a parse branch that falls back to the default for an invalid value rather than discarding the whole file.
4. `serializeSettings()` — write it only when it differs from its default, keeping the file sparse.
5. `SETTING_KEYS`.
6. A row in `buildSettingItems()` and a branch in `applySettingChange()` in `settings-menu.ts`, placed in the order the element renders.
7. Live-apply handling in `applySettings()` in `index.ts`, if the change needs more than a repaint (disposing a poller, forcing a full redraw on a row-count change).

Steps 1 and 5 are enforced: omitting the key from `SETTING_KEYS` fails `npm run typecheck` by name, and a test asserts it matches the keys of `defaultSettings()`. Nothing enforces steps 3, 4, 6 or 7 — a setting missing from `serializeSettings` applies live and never persists.

Compatibility rules, because old and new versions share one file:

- **Never change a key's type or meaning — add a sibling key.** This is why `showCacheCelebration` stayed a boolean when it gained animation styles: an older version reading a repurposed key falls back to its default and can write that fallback back.
- **Unknown keys survive an older version; unknown *values* do not.** A theme name a reader does not recognise falls back to `default`, and a whole-file write from that reader drops the choice. Extending a cosmetic enum is fine; encoding behaviour in one is riskier than adding a key.
- **Keep settings independent.** Per-key saves mean two fields can be written by different sessions at different times, so resolve any relationship between settings at render time, not on disk.

## Themes

| Name | Notes |
|---|---|
| `default` | The palette this package has always used — blue model, cyan branch, neon magenta/cyan cache badge |
| `dracula` | [Dracula](https://draculatheme.com), with the pink `#ff79c6` branch color used in Herdr sidebar configs |
| `github-dark` | GitHub's dark default |
| `catppuccin-mocha` | [Catppuccin](https://catppuccin.com) Mocha |
| `white` | No color: white text, dimmed punctuation, a white/grey badge flash |

A theme maps eleven roles — `model`, `path`, `branch`, `text`, `dim`, `ok`, `warn`, `caution`, `danger`, `accent`, and the two `celebration` badge frames — so switching recolors every element at once without changing a single character of rendered text. `ok`/`warn`/`caution`/`danger` drive the context meter, the usage meters, and the dirty/ahead/behind markers and CI marks alike, so the warning gradient stays legible in every theme. An unknown theme name in the settings file falls back to `default`.

### Repo aliases are no longer built in

Up to 0.2.x this package hardcoded five alias pairs and stripped a `platform-` prefix from every other repository. Those rules were specific to one machine and shipped to everyone. From 0.3.0 the alias map starts empty and repository names render verbatim — add whatever pairs you want under `/statusline → Repo aliases`.

## Subscription usage meters

When Pi's `~/.pi/agent/auth.json` contains OAuth credentials for Anthropic (Claude subscription) and/or OpenAI Codex, line 1 shows **percent remaining** for each rate-limit window after the context meter:

- ` 97·54` — Claude 5-hour, then weekly remaining percent (Nerd Font `nf-cod-claude` icon). Subscriptions with a model-scoped weekly limit (e.g. Fable) show it as a third number — ` 97·54·24` — and it is omitted when the account has none. A plan with no 5-hour limit shows the weekly numbers alone — ` 66·96`, weekly then model-scoped weekly.
- ` 92·99` — Codex 5-hour, then weekly remaining percent (`nf-cod-openai` icon). Which windows exist is a property of the plan, so the slots are filled from the payload's window spans rather than from its plan name: a plan with no 5-hour limit shows the weekly number alone — ` 45` — and a free plan, whose single window is monthly, shows that one number in the same place.

Numbers are colored by remaining headroom: green above 60, yellow 41–60, orange 16–40, red at 15 and below.

Usage is fetched from the providers' own usage endpoints with Pi's stored tokens — read-only; tokens are never refreshed or written. Fetches are driven by session start, each turn, and a ten-second tick while the footer is mounted, throttled per provider — five minutes for Claude, sixty seconds for Codex (the Anthropic usage endpoint rate-limits aggressively), and are strictly best-effort: on any failure the last-known value is kept, and providers without credentials (or before the first successful fetch) are simply omitted, leaving the statusline exactly as before. While a provider that *does* have credentials still has no value, the throttle drops to 30 seconds — Pi only refreshes an expired OAuth access token when that provider is first used, so a session starting with a stale Anthropic token would otherwise show no Claude meter for a full interval.

### Which account each meter shows

With a single login per provider — the ordinary case, including logging out and back in as a different Anthropic account — nothing here applies: each meter shows that provider's account, exactly as before.

When [`@hank-warren/pi-multi-login`](../pi-multi-login/README.md) has registered additional logins (`anthropic-work`, `openai-codex-alt`), a provider family can hold several accounts at once. Each meter then shows **the account behind the main model**, falling back to the base account (`anthropic`, `openai-codex`) when the main model belongs to the other family. So switching the main model between two Claude logins swaps the Claude meter and leaves the Codex meter alone, and a login used only for background work — such as a `pi-auto-permissions` reviewer, which is never the main model — is never polled at all. There is deliberately no marker for *which* account is shown: the meter tracks whatever you are actually spending.

### Polling and the shared cache

Polling is host-wide, not per-session. Usage percentages describe the account rather than the session, and a busy machine runs dozens of pi processes, so every process shares `~/.pi/agent/statusline-usage.json`, written atomically via a temp file and rename. It is keyed by **credential id**, one entry per account, each holding that account's last good values plus the time its last poll was *started*. A session adopts the cached values for its selected accounts on first refresh — so the meters are populated before it has issued a single request, and switching back to an account polled earlier repaints with no request at all — and only polls an account whose timestamp is older than the interval. Keying by account rather than by provider family is what lets two sessions on two different Anthropic logins coexist: keyed by family, each looked like an account switch to the other, so they evicted each other's values and re-polled every cycle.

The two intervals differ because the endpoints do. OpenAI's own Codex CLI polls `wham/usage` every sixty seconds, and independent community tools converge on the same figure, so matching the first-party client is well inside what that endpoint expects. Anthropic's usage endpoint is the opposite — it rate-limits hard enough that a whole ecosystem of statusline tools has been stuck in permanent 429 loops — so Claude keeps the conservative five minutes. The two had shared one interval only because it was written for the stricter of them, leaving the Codex meter five times more conservative than the vendor's own client for no reason.

The ten-second tick does not increase request volume; it only stops the meters from being pinned to turn boundaries. A throttled refresh issues no request at all — it reads `auth.json` and the shared cache, publishes whatever another process has already fetched, finds the poll gate closed and returns — so the tick costs two small local reads and buys the two things the previous turn-driven cadence could not: an **idle** session's meters keep moving (quota recovers on a wall clock, not on your turns), and a sibling process's fresh values are adopted within one tick instead of waiting for this session's next turn to end. It also means the poll itself happens when the five-minute window opens rather than at the first turn that ends after it. The tick is `unref`ed, runs only in TUI mode, and stops with the footer — so turning the usage segment off still stops all polling.

A provider answering **429** is left alone before being polled again. When the response carries a usable `Retry-After` — either form, delta-seconds or an HTTP-date — that instruction is authoritative and is used exactly. Otherwise a flat fifteen-minute window applies, because a 429 that says nothing about when to return is only telling us the endpoint wants a break. A `Retry-After` that is not in the future is discarded rather than clamped: Anthropic's usage endpoint is widely reported to answer `retry-after: 0` while still refusing requests, so obeying it literally would retry straight back into the limit that produced it. Any successful poll clears the block.

Cached values also expire at a **window boundary**, not just by age. Each entry records the soonest moment any of its windows rolls over — from Anthropic's `resets_at`, or Codex's `reset_at` (absolute, preferred) or `reset_after_seconds` (relative, resolved against our clock). Once that moment passes, the stored percentages describe the window that just *ended*: they are not merely old, they are wrong, and no age-based expiry can see it. Such a value is never adopted from the cache and never kept as a last-known-good, and the account becomes pollable immediately rather than waiting out its interval, so the post-reset numbers appear promptly. An active 429 backoff still outranks a boundary — a rate-limited endpoint is the last thing to argue with the moment its window turns over. A value carrying no boundary at all, which is what an entry written by an older statusline looks like, never expires this way.

Cache entries stay compatible in both directions: a Codex entry written by a statusline older than 0.6.0 carries no 5-hour value, so a newer one renders it as a single weekly number until its own next poll fills the second slot, and an older reader ignores the extra value entirely. A Claude entry without a 5-hour or weekly value is written only by 0.13.0 and later; a session still running an older statusline shows `undefined` for the missing value until it restarts.

An account answering `429` is parked for fifteen minutes (tracked per account, so a rate-limited Anthropic never stops codex from updating) and stops counting as pending, since retrying harder is what earns the rate limit in the first place. Every cache entry is keyed to a fingerprint (a sha256 prefix, never the token itself) of the credential that fetched it: switching accounts — or rotating a token — discards that entry's numbers and backoff and polls immediately, so an exhausted old account's meters never masquerade as the new account's. A logged-out account fails the same check, so the file garbage-collects itself.

Requires a Nerd Font new enough to include the codicon brand glyphs (v3.5.0+); older fonts render them as replacement boxes.

## Custom items

Everything above is built in. **Custom items** are the escape hatch: each one produces one line, and that line becomes a segment on line 1, after the usage meters and before the worktree line. This is how a personal metric — a self-hosted quota pool, a deploy status, an on-call flag — gets onto the statusline without being packaged for everybody else.

A value comes from one of two places: a **shell command** you configure (below), or a **function another extension registers** ([Providing an item from an extension](#providing-an-item-from-an-extension)). They share one scheduler, one timeout, one failure grace and one row in `/statusline`.

The contract is deliberately [Claude Code's status line](https://docs.claude.com/en/docs/claude-code/statusline) contract: a command, JSON about the session on **stdin**, one line on **stdout**, ANSI colors passed through. A script written for Claude Code runs here mostly unchanged (see [differences](#differences-from-claude-codes-status-line)).

There is no default item, and with an empty list the feature costs nothing: no process is spawned and no timer runs.

### Adding one

The quickest way is `/statusline` → **Custom item list** → **Add custom item…**. Type one line describing what the item should show (or press Enter and let the agent ask), and the menu closes and sends the agent a message carrying the whole contract below plus the settings path. The agent writes the script, tests it the way the statusline will run it, adds the entry, and tells you to reopen `/statusline`. That message is the only place the contract is injected — it costs nothing until you ask for an item, which is why this package ships no skill for it.

By hand, items live under `customItems` in `~/.pi/agent/statusline-settings.json`. The file is not created for you until a setting is changed, so write it if it is absent:

```json
{
  "customItems": [
    {
      "id": "cpa",
      "command": "~/bin/cpa-quota --statusline",
      "refreshInterval": 60,
      "timeout": 5
    }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `command` | yes | Shell command line. Run through `sh -c` (`cmd /d /s /c` on Windows), so pipes, `$VARS`, and `~` work. |
| `id` | no | Stable name, used by the `/statusline` submenu and in error messages. Defaults to `item-1`, `item-2`, …; duplicates get a `#2` suffix. |
| `refreshInterval` | no | Seconds between forced re-runs, on top of the event-driven ones. Omit for event-driven only. |
| `timeout` | no | Seconds before the command is killed. Default `5`, capped at `30`. |
| `enabled` | no | `false` hides the item and stops it running. This is the one field `/statusline` writes. |
| `type` | no | `"command"` (the default, and what an entry pasted from Claude Code carries) or `"extension"` for an item another extension provides. Any other value is preserved but not run. |

Items render in configuration order, each as its own ` | `-separated segment.

**The file is read when a session starts and whenever `/statusline` opens.** After editing it by hand, open `/statusline` and press Esc to load the change into the running session; nothing watches the file.

### Providing an item from an extension

A command is the right escape hatch for a one-off script, and the wrong shape for anything that wants to be a package: the script has to be on `PATH` on every host, it is updated by whatever put it there rather than by pi, its config lives outside any package, and it costs a process spawn per refresh for a value that could be a function call.

So an extension can provide the value directly. pi-statusline emits one event carrying a `register` callback; nothing here imports a provider, and a provider imports nothing from here — the event name is the whole coupling.

```ts
export default function myProvider(pi: ExtensionAPI): void {
  pi.events?.on("pi-statusline:custom-items:request", (payload) => {
    const register = (payload as { register?: unknown }).register as
      | ((item: {
          id: string;
          run: (payload: Record<string, unknown>, signal: AbortSignal) => Promise<string | null>;
          refreshInterval?: number;
          timeoutMs?: number;
        }) => boolean)
      | undefined;
    if (typeof register !== "function") return;

    const accepted = register({
      id: "quota",
      refreshInterval: 60,
      timeoutMs: 5_000,
      run: async (_session, signal) => {
        const response = await fetch("http://localhost:9000/quota", { signal });
        if (!response.ok) throw new Error(`quota feed ${response.status}`);
        const { remaining } = (await response.json()) as { remaining: number };
        return remaining > 0 ? `\u001b[32m${remaining}%\u001b[0m` : null;
      },
    });
    // Refused only for an unusable `id` or `run`. Nothing else reports it, so a
    // provider that drops this sees a segment that simply never appears.
    if (!accepted) throw new Error("pi-statusline refused the quota item");
  });
}
```

The contract is the command contract, minus the process:

- `payload` is **exactly the JSON a command gets on stdin**, already parsed, and built fresh for each run — a script ported into an extension reads the same fields.
- The return value is the segment: one line, [sanitised the same way](#what-the-command-should-print) and capped at 120 characters. `null`, `undefined` or `""` hides the item.
- **Throwing is failing.** The message is what `/statusline` shows, and it counts against the same three-failure grace as a non-zero exit.
- `signal` aborts at `timeoutMs` (default 5s, capped at 30s). A run that ignores it is not awaited past the deadline; its late value is dropped.
- `register` is idempotent on `id`: registering again replaces the function and cancels the run in flight, so a provider can re-register whenever its configuration changes.
- `register` **returns `false`** if the `id` is empty or `run` is not a function. It never throws — a throw here would be reported as *your* extension failing rather than as a registration pi-statusline refused — and a refused item has no row and no error anywhere, so the boolean is the only place a typo is visible.

**The event is emitted when a session starts and again every time `/statusline` opens**, in interactive mode only. A provider therefore does not have to load before pi-statusline — subscribe in your factory and the request will come.

There is no `unregister`. A registration lives as long as **pi-statusline's own** extension instance, not the provider's: re-registering the same `id` replaces it, and everything is discarded when pi-statusline reloads. A provider that is unloaded mid-session without pi-statusline reloading leaves its `run` behind, still being called on the refresh interval — in practice a `/reload` reloads both, so this is a note rather than a caveat.

The settings file still owns **order and enabled**:

| Entry in `statusline-settings.json` | What happens |
|---|---|
| none | the item is appended after your own, switched on |
| `{ "id": "quota", "type": "extension" }` | binds there: your position, your `enabled`, and any `refreshInterval`/`timeout` you name overrides the provider's |
| an entry with a `command` and the same `id` | **conflict.** Your command keeps running and the row reads `id also provided by an extension — remove one`; an extension never silently takes over a row you wrote |

Switching an extension's item off in `/statusline` writes `{ "id": "quota", "type": "extension", "enabled": false }` to the file — that entry is also how you give it a fixed position among your other items. Rows for these items are tagged `(extension)` in the submenu.

### When a command runs

- at session start,
- at the end of every turn,
- every `refreshInterval` seconds, if set.

A run is skipped while that item's previous run is still going, so a slow command degrades to a lower refresh rate instead of piling up processes. Two runs of the same item are never closer than one second, whatever triggers them. The timer only exists if some enabled item asked for one, ticks at the shortest interval among them, and is `unref`ed and stopped with the footer — turning **Custom items** off in `/statusline` stops all of it.

Use `refreshInterval` for anything whose value moves on a wall clock rather than on your turns: a quota pool refills while you are reading a diff, and an idle session would otherwise show the number from your last turn.

### What the command receives

One JSON object on stdin, and `COLUMNS` in the environment (the footer's current width, exactly as Claude Code provides it):

```json
{
  "version": 1,
  "session_id": "019fafa7-29c0-7e99-9f82-5794d5721848",
  "cwd": "/home/hank/repos/pi-extensions",
  "model": { "id": "gpt-5.6-sol", "provider": "openai-codex" },
  "git": { "branch": "main", "dirty": false, "ahead": 0, "behind": 0 },
  "context_window": { "used_tokens": 40000, "context_window_size": 1000000, "used_percentage": 4 },
  "usage_remaining": {
    "claude": { "five_hour": 97, "seven_day": 54, "scoped_weekly": 24 },
    "codex": { "five_hour": 92, "weekly": 99 }
  }
}
```

`git` is `null` outside a repository, `usage_remaining.claude` / `.codex` are `null` without credentials for that provider, each window inside them (`five_hour`, `seven_day`, `scoped_weekly`, `weekly`) is `null` when the account has no such window, and `context_window.used_tokens` is `null` before Pi can estimate it. Handle absence rather than assuming a field.

### What the command should print

The **first line of stdout** becomes the segment. Anything after it is ignored — this is a segment on a shared line, not a row the item owns.

- **Colors work.** SGR escapes (`\033[32m`) pass through. Every other escape sequence is stripped, because a cursor move or an erase-line would corrupt the frame the footer is drawn into. Control characters go too, and tabs become spaces.
- **Print nothing to hide.** Empty output is a valid answer, not a failure: it is how an item shows itself only when it has something to say.
- **Output is capped** at 120 characters before the statusline's own truncation.
- **Exit non-zero to signal failure.** The first line of stderr is kept and shown in `/statusline`.

### When a command fails

Failures never reach the agent — the statusline is best-effort and stays silent. A failing item keeps its last good value for up to three consecutive failures, then drops it. That grace is deliberate in both directions: one blip (a laptop between networks) should not blank a working display, and a value that has quietly gone stale is worse than an empty slot, because the number stays plausible while describing a world that has moved on.

To see what an item is doing, open `/statusline` → **Custom item list**. Each row shows its current value, or why there isn't one: `disabled`, `exit 3: …`, `timed out after 5s`, `empty output`, `no value yet`, or — for an entry with no command — `no command; waiting for an extension to register this id`. Enter toggles an item on or off; commands themselves are edited in the file.

### Keep it fast

The command runs on the footer's schedule, so treat it like a prompt segment. Do slow work elsewhere — a systemd timer, a cron job, a background daemon — and let the item read the result:

```json
{ "id": "quota", "command": "cat /run/user/1000/quota.txt 2>/dev/null", "refreshInterval": 30 }
```

If the item must do the work itself, cache it keyed by `session_id` from the payload (a PID changes every run and defeats the cache).

### Examples

A clock, the smallest possible item:

```json
{ "id": "clock", "command": "date +%H:%M", "refreshInterval": 30 }
```

Kubernetes context, colored, hidden when unset:

```json
{ "id": "k8s", "command": "kubectl config current-context 2>/dev/null | sed 's/.*/\\x1b[35m&\\x1b[0m/'", "refreshInterval": 300 }
```

Pooled subscription headroom across several accounts behind a self-hosted gateway — the case this feature was built for, where the built-in meters cannot help because they read *this* session's credential, not a round-robin pool:

```bash
#!/usr/bin/env bash
# ~/bin/cpa-quota --statusline
curl -sf -m 3 -H "Authorization: Bearer $CPAMP_ADMIN_KEY" \
  "$CPAMP_URL/v0/management/auth-files" |
  jq -r '[.files[] | select(.disabled != true) | .quota.signals]
         | map(select(."X-Codex-Primary-Used-Percent"))
         | if length == 0 then empty else
             "\u001b[36mcpa\u001b[0m " +
             (map(100 - (."X-Codex-Primary-Used-Percent"|tonumber)) | add / length | floor | tostring) + "/" +
             (map(100 - (."X-Codex-Secondary-Used-Percent"|tonumber)) | add / length | floor | tostring)
           end'
```

Using the session payload — warn only when this session's model is on a nearly exhausted account:

```json
{ "id": "low", "command": "jq -r '.usage_remaining.codex.five_hour // 100 | if . < 15 then \"\\u001b[31mLOW \\(.)%\\u001b[0m\" else empty end'" }
```

### Testing an item

The command is an ordinary program, so run it the way the statusline does:

```bash
echo '{"model":{"id":"gpt-5.6-sol"},"usage_remaining":{"codex":{"five_hour":22,"weekly":55}}}' \
  | COLUMNS=120 sh -c '~/bin/cpa-quota --statusline'
```

If that prints one short line, the item will render.

### Differences from Claude Code's status line

| | Claude Code | pi-statusline |
|---|---|---|
| Scope | one command owns the whole status line | many items, each a segment after the built-in ones |
| Config | `statusLine` object in `settings.json` | `customItems` array in `statusline-settings.json` |
| Multi-line output | each line becomes a row | only the first line is used |
| Rate-limit fields | `rate_limits.*.used_percentage` | `usage_remaining.*` — **remaining**, the inverse |
| Refresh | every assistant message, 300 ms debounce | session start, turn end, optional `refreshInterval` |
| Width | `COLUMNS` and `LINES` | `COLUMNS` |

The naming of `usage_remaining` is the one difference worth checking when porting: reading a *remaining* percentage as a *used* one silently inverts the meaning, and a green bar that means "nearly out" is worse than no bar.

### A note on trust

An item is a command that runs automatically in every TUI session, so `customItems` is executable configuration, exactly like Claude Code's `statusLine` or a shell rc file. Write there is code execution: keep `~/.pi/agent/statusline-settings.json` under your own account (Pi writes it `0600`), and treat an item copied from the internet with the same suspicion as a shell script from the internet.

## Cache-hit celebration

Whenever one assistant response reaches a prompt-cache hit rate of at least 96%, a temporary module is appended after context usage for about two seconds:

```text
gpt-5.6-sol | pi-extensions:main | 135k/272k | ⚡96%·CACHE·HIT
```

Only the `⚡96%·CACHE·HIT` badge animates, at 60 ms per frame. The existing model, repository, context, separators, worktree, and session-ID rendering do not change.

### Animation styles

`/statusline → Cache celebration` cycles through `off` and five animations:

| Style | Motion |
|---|---|
| `flash` | The whole badge alternates between the theme's two celebration colors (the default, and what shipped before 0.4.0) |
| `wave` | A bright crest sweeps left to right, trailing back into the base color |
| `pulse` | The whole badge ramps between dim and bright on a triangle wave |
| `rainbow` | A full-spectrum gradient rotates along the characters |
| `sparkle` | Random characters flare to the highlight color and decay |

Every style except `rainbow` is derived from the active [theme](#themes)'s two `celebration` roles, so they recolor with the theme — in the `white` theme they stay greyscale. `rainbow` is full-spectrum by design and ignores the palette.

Selecting the row previews it live: the real statusline below the menu loops the badge at 96% so you see the final rendering in context, and the loop stops as soon as you move to another row or close the menu. Choosing `off` keeps your style, so turning the celebration back on restores it.

To compare styles outside pi, or to iterate on their implementations:

```bash
npm run demo:celebrations              # every style on a real statusline
npm run demo:celebrations -- --matrix  # every style against every theme
```

That script imports the shipped styles directly, so editing `celebration-styles.ts` and re-running shows exactly what the extension will render.

The rate is evaluated per provider response as:

```text
cacheRead / (input + cacheRead + cacheWrite)
```

Output and reasoning tokens are excluded because they are not prompt-cache candidates. A zero-token denominator does not trigger the effect, exactly 96% does, and only the displayed percentage is rounded. Another qualifying response during the animation restarts it from frame zero with the new percentage. After expiry, the original statusline is restored exactly.

## Worktree/PR tracking behavior

- Tool calls on the active Pi session branch track worktrees directly under the configured worktree root. Absolute, `~/`, and `$HOME/` spellings of that root all match.
- The current linked checkout is also included, even outside that root. After `/statusline clear`, explicitly targeting its path or using a relative file path inside it with `read`, `write` or `edit` brings it back. Other checkouts outside the root stay excluded.
- Worktree paths appearing only inside Bash heredoc payloads are ignored.
- Merged and closed PR worktrees are hidden.
- State is rebuilt on reload and tree navigation; deleted worktrees are pruned.
- Git state refreshes after each turn.

### PR lookups

PRs are looked up with `gh api graphql`, **one request per repository**: every tracked worktree of that repository rides in the same query, its branch names passed as GraphQL variables. `gh` resolves the repository from the worktree's remotes the same way `gh pr view` does, so `gh repo set-default` applies. Without `gh`, or outside GitHub, the lookup fails quietly and the line shows no PR.

Lookups run on a five-second timer that only checks whether anything is due — a tick with nothing due reads nothing and spawns nothing — plus right after a worktree is first tracked and at each turn end. A repository is due when any of its worktrees is:

| State | Rechecked after |
|---|---|
| an [event stream](#event-streams) reported a change to its PR | 2 s after the event |
| this session just ran `gh pr create\|merge\|ready\|close\|reopen`, `gh run rerun\|cancel`, `gh workflow run`, or `git push` | 10 s after the command finishes, once, every tracked repository |
| pushed or switched branch since the last lookup | 15 s |
| open PR with checks still running | 20 s for their first 15 min, then 1 min until 30 min, then 5 min; 2 min (then 5 min) while its event stream is live |
| published branch, no PR yet | 60 s |
| branch on no remote (never pushed) | 10 min |
| open PR, checks settled or absent | 5 min; 15 min while its event stream is live |
| merged or closed | never — hidden, and only looked up again after a push or branch switch |

The command trigger watches this session's Bash calls (including ones a codemode script makes) and costs nothing until one of those commands runs. It cannot see actions taken on github.com or in another terminal; without an event stream those wait for the ordinary cadence below, which for a settled PR is up to five minutes.

"Pushed" means the same-named remote-tracking branch (`refs/remotes/*/<branch>`, read from git's ref files, no process) moved. A local commit does not count: GitHub cannot see it. A branch is published when that ref exists or the branch tracks a same-named upstream.

Most CI finishes within 5-10 minutes, so the first 15 minutes of a head's checks are watched closely and a result shows up within about 20 seconds, keypress or not. Checks still running after that are long or stuck (a required check that never reports leaves the rollup `EXPECTED` forever), so they slow down rather than pin a fast poll. The clock starts when any session on the host first sees that head's checks running, and a new push restarts it.

Once no turn has ended for ten minutes, absent, settled and unpublished lookups slow to ten minutes; running checks keep their own schedule. After an hour with no turn the tracker stops asking GitHub anything until the next turn or tool call.

A failed lookup keeps the last known PR and backs off per repository: 1 min, doubling per consecutive failure up to 30 min. A repository `gh` cannot map to GitHub (no GitHub remote) is not asked again for six hours. A rate-limited answer pauses every repository on the host for fifteen minutes, because GitHub's limits belong to the account.

#### Event streams

[GitHub Event Streams](https://docs.github.com/en/integrations/how-tos/using-github-event-streams) is a preview, enabled per account from a waitlist, that pushes pull request changes over Server-Sent Events. With **PR event streams** on (the default), each TUI session opens one stream per open PR on its worktree line, capped at 20, subscribed to head changes (pushes), finished check suites, and state changes (merged, closed, reopened, draft). An event carries no state, so it only makes that worktree's repository due: the lookup runs 2 s later through the same GraphQL query, lock and host cache as any other, and a burst of events (one per check suite) costs one lookup. A change made on github.com or from another machine shows up within seconds instead of at the next settled poll.

While a PR's stream is open, polling for it drops to a safety net: 15 min when settled, 2 min while checks run. The 2 min stays because commit statuses (the older status API some external CI and bots still use) send no events. When the stream drops, the normal cadence takes over at once. Every (re)connect makes the PR due, because events missed while disconnected are not replayed. A stream silent for 45 s (the server sends heartbeats every 15 s) is treated as dead and reopened. Failures back off from 2 s, doubling up to 5 min.

Subscriptions are created with `gh api -X POST /event-subscriptions`. Creating an identical one returns the existing subscription, so sessions watching the same PR share it. They are never deleted, since another session may still be using them, and expire after GitHub's 24 hours. The stream itself is fetched in-process with the token from `gh auth token --hostname github.com`, held in memory and sent only to `api.github.com`. Only `github.com` PRs are streamed. An account without access gets `403` "Event subscriptions are not enabled for this account": the first refusal writes `~/.pi/agent/statusline-prs/events.json`, and every session on the host polls instead for six hours before asking again. Any other refusal (a `403` from SSO enforcement or a secondary rate limit, no access to the repository, the 100-subscription cap) rests only that PR for 30 min, polled as usual. Streams close when the session goes dormant (an hour without a turn) and reopen with its next turn or tool call. Print and RPC modes never open them.

#### Shared across sessions

PR answers are host-wide, like the usage meters: every pi process shares `~/.pi/agent/statusline-prs/`, one file per repository (keyed by its common git dir) plus `host.json` for a rate-limit pause. A session whose lookup is due first reads that file and adopts any newer answer for the same push. When it does ask, the query also carries the other sessions' branches in that repository: every pushed branch some session has asked about in the last hour, except ones whose PR is already merged or closed, up to 40 per query. So fifty sessions over one repository cost one lookup per interval rather than fifty, whether they share a branch or each work in their own worktree; the repository is polled at the pace of its most urgent branch, and every other branch rides along. Before asking GitHub, a process takes a lock file for the repository; while another holds it, the rest skip the tick and adopt its answer on the next one. Locks older than thirty seconds belong to a dead process and are taken over. Writes are atomic (temp file and rename), and branches nobody has asked about for a week are dropped. A tracker rebuilt by tree navigation or a reload starts from the cache instead of re-asking.

A branch name can outlive its PR — a new worktree reusing the name of one that was merged. The query fetches each branch's five newest PRs, and an open one always wins. A merged or closed PR only counts when it holds this worktree's work: its head commit is checked out, or the branch tracks a same-named remote branch with nothing unpushed. Otherwise the old PR is ignored and the worktree stays visible. The choice is re-made from the last answer whenever local state changes, so committing on top of a merged PR's head brings the worktree back without a lookup.

When Pi detects OSC 8 hyperlink support (Herdr, Kitty, Ghostty, WezTerm, iTerm2, and others; override with `PI_HYPERLINKS` or the `terminal.hyperlinks` setting), the PR number is underlined and links to the pull request, so Ctrl/Cmd+click opens it. Without hyperlink support it renders as plain colored text.

## Fullscreen TUI mode

Pi's fullscreen renderer only re-emits terminal rows whose rendered content changed. The worktree and session-ID lines are static for the life of a session, so if their cells ever desync from Pi's row cache — stale transcript text, a process sharing the tty, a stray escape sequence — nothing repaints them and the artifact persists.

To repair that promptly without repeatedly clearing the screen, a one-second sweep changes an invisible marker on the fullscreen footer and draws a targeted differential frame. Only the statusline rows compare as changed, so they repaint at most once per second even while the rest of Pi is actively rendering. A 30-second forced full redraw remains as a fallback for corruption outside the footer, throttled to at most one every five seconds and also requested at turn boundaries.

Each sweep repairs only if Pi has drawn a frame since its last repair. After Pi's last frame the footer is repainted once more within a second and the whole screen once more at the next 30-second sweep. After that an idle session writes nothing, which matters when many sessions are open over a remote connection. Text that another process writes over a session that is already silent therefore stays until Pi draws its next frame, for example at the next key press.

Both repair layers are skipped entirely in regular TUI mode, which reprints its whole block each frame and therefore self-heals. Only the slower forced fallback can drop a scrollback text selection highlight for a single frame.

## Install

```bash
pi install npm:@hank-warren/pi-statusline
```

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for release history.

## License

MIT — see [LICENSE](LICENSE).
