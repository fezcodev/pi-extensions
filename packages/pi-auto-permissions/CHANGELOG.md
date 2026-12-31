# @hank-warren/pi-auto-permissions

## 0.33.0

### Minor Changes

- be6bed0: In an RPC client such as T3 Code, an approval is now a `confirm` with the guardian's note and the whole command, so the client treats it as an approval that only a person can answer. Answers to `ask_user_question` no longer authorize a command there, because the client may let another agent give them.

## 0.32.0

### Minor Changes

- Log which question keeps a command from being fast-approved.

  With `fastReviewer.mode: "active"` and `shadowLog.enabled: true`, `fast-shadow.jsonl` gets one line per review: the fast reviewer's scores, `stoppedBy`, and the full reviewer's decision and time. The command text is not in it. Without `shadowLog.enabled: true` active mode writes no log, as before. What is approved is unchanged.

## 0.31.1

### Patch Changes

- Show the reviewers the whole message your reply answers.

  - **Messages that end a turn.** An assistant message with no tool call is now sent whole. It used to be cut to its first 700 and last 300 characters, so after "yes, delete those" the reviewer could miss which files you had approved. Text sent alongside tool calls is still capped at 1000 characters.
  - **Compaction summaries.** These are now sent whole instead of being cut at 4000 characters.

  What can authorize a command is unchanged: assistant text and summaries are context only, and your policy still decides what needs approval by name.

## 0.31.0

### Minor Changes

- Give the reviewers the evidence they were missing, and keep their conversations small.

  - **Script results and related output.** The reviewers now see an excerpt of what a codemode script returned, and up to 1500 characters of each shell output instead of 400. Recent output of `bash`, `read`, `process` and `codemode`, including calls inside a running script, is also kept in memory and searched for the names in the proposed command; the best-matching lines travel beside the action as untrusted `<RELATED_OUTPUT>`. A runbook step in the middle of a long file now reaches the reviewer. File lines can therefore reach your reviewer providers: files that exist to hold credentials are skipped, and credential-shaped text is redacted from every excerpt.
  - **Pruning.** Once a review's prompt passes 120,000 tokens, the conversation is rebuilt with your messages whole, the newest 20 tool calls in full, and older calls shortened to their command and status. Older calls used to lose the command. The fast reviewer follows the same rule.
  - **`mktemp` deletes.** `D=$(mktemp -d) … rm -rf "$D"` in one command is no longer sent back for a literal path. A glob or path under the variable still is.
  - **Mark as wrong.** `/auto-permissions` → Recent denials can record that a denial should have been an approval. It is logged beside the denial for policy tuning and allows nothing.
  - **Lost conversations.** A review that fails because the provider lost the reviewer conversation (`409 conflict_error`) is retried once with the full evidence.

  Existing reviewer lineages rebuild once after upgrade, because the reviewer prompt changed.

## 0.30.2

### Patch Changes

- Recognise the reviewer's own files under every path Pi 1.11 accepts. Pi 1.11 keeps a leading `@` and unicode spaces in a path, so a symlink with such a name could reach the policy or config without a review. The reviewer is now also told which of its files a write really changes, so it no longer approves a change to its policy made through a link with another name.

## 0.30.1

### Patch Changes

- Await `modelRegistry.getAvailableOfType("classifier")` before opening `/auto-permissions` so the Fast reviewer model picker no longer crashes with `TypeError: available is not iterable`, and route non-`openai` `openai-decisions` providers (such as `github-copilot`) through `modelRegistry.classify()`.

## 0.30.0

### Minor Changes

- Add an opt-in decision-model fast reviewer tier (`fastReviewer`) in front of the full LLM guardian.

  - **Two-tier pure inference (no allowlists):** when enabled, the fast tier evaluates the same `POLICY.md`, instruction files, session environment, and conversation evidence as the full reviewer via six single-prefill questions (`verdict` plus `block_listed`, `prints_possible_secret`, `violates_user_constraint`, `needs_revise`, and `complex_or_mistake`). Off by default until configured.
  - **Modes and fail-closed escalation:** `shadow` (default when configured) runs the decision model in parallel with the full reviewer, keeps the full reviewer's verdict, and logs comparisons (including `falseApprove`) to `fast-shadow.jsonl`. `active` fast-approves clean `all-shell` commands meeting `minApprove` (default `0.70`) and `maxFlag` (default `0.03`), collapsing fast approvals to a single `⚡ approved` status line, and escalates anything guarded, uncertain, flagged, refused, or errored to the full reviewer. Reviewer-file edits are never fast-reviewed.
  - **Explicit prompt caching on OpenAI `/v1/decisions`:** for `openai-decisions` models such as `openai/gpt-6-luna`, sends the policy and append-only evidence batches with explicit 30-minute cache breakpoints and keeps the proposed command uncached at the end; other classifier providers fall back to Pi's `modelRegistry.classify()`. Fast-tier calls log usage to `usage.jsonl` under `label: "fast-guardian"`.
  - **`/auto-permissions` settings menu:** adds `Fast reviewer` (`off` / `shadow` / `active`) and `Fast reviewer model` (searchable picker over available decision models), persisted live without disturbing hand-written config keys.

## 0.29.4

### Patch Changes

- Launching a child agent whose task tells it to report back with a plain `hc send` to this session's terminal no longer asks the user. The reviewer still asks for keys or forced input into the session's own terminal (`hc keys`, `hc send --force`), however wrapped, because those can answer its prompts; a plain send arrives as an untrusted agent message, and hc refuses it while the session is blocked on a prompt.

## 0.29.3

### Patch Changes

- The RPC approval prompt passes `blockedKind: "permission"` to `ctx.ui.select` (pi 1.6.1), so it reports itself as a permission request rather than `select()`'s default question, matching the TUI prompt. Pi's RPC protocol does not forward `blockedKind` yet, so a pi-agents parent still shows a forwarded approval as a question until it does.

## 0.29.2

### Patch Changes

- Reviewer evidence keeps a multi-select dialog answered with nothing checked: it is recorded as `selected none of the options`, with the user's note quoted, so a constraint written in that note reaches the reviewer while no option is authorized.

## 0.29.1

### Patch Changes

- A `--rm` flag is no longer read as a delete by the default rules. `docker run --rm -w /w …` used to hit the hard-deny "Delete of a critical path"; every rm/rmdir rule now ignores an `rm` preceded by `-`, `.` or a letter, while `rm`, `sudo rm`, `/bin/rm`, `xargs rm` and `-exec rm` still match.

## 0.29.0

### Minor Changes

- A policy file for the reviewer, and the agent's instruction files become context.

  - **`POLICY.md`.** What you allow now lives in one Markdown file beside the config (`~/.pi/agent/pi-auto-permissions/POLICY.md`, or next to wherever `PI_AUTO_PERMISSIONS_CONFIG` points). It is plain prose, read on every review, and the only place that can name what is yours, make a block-listed action routine, or say what a go-ahead covers. Pi never loads it into the agent's prompt.
  - **Instruction files are context.** The guardian still reads every `AGENTS.md` / `CLAUDE.md` Pi loaded for the agent, to learn what the project is and what a documented workflow such as "deploy" consists of. They no longer authorize anything, wherever they live, and the guardian does not enforce their conventions. In an untrusted project only the agent directory's own files are read, as before.
  - **The agent cannot rewrite the policy unreviewed.** A change to `POLICY.md` or to the config file is reviewed whichever tool makes it. The `edit` and `write` tools, otherwise not gated, are reviewed for those two paths with the whole change in the request, the prompt and the log, and the guardian approves only a change you asked for. A shell command that names the config directory, or its name together with either file's name, is reviewed even when no rule matches. No rule, policy statement or trusted group turns this off.

  **Breaking:** an `AGENTS.md` outside a repository (or in the agent directory) no longer acts as your policy. Move the statements you wrote for the guardian (what is yours, what is routine, what always asks) into `POLICY.md`. `guardianPolicy` in the config is unchanged.

  Existing reviewer lineages rebuild once after upgrade, because the reviewer prompt changed.

## 0.28.0

### Minor Changes

- The guardian reviews permission, not quality, and a failed review gets one retry.

  - **Narrower `revise`.** The reviewer prompt limits `revise` to a block-listed command that a narrower one could replace, a command that breaks something the user said, and a delete whose target is an unresolved shell variable. It states every condition in one reason, as conditions and not as a drafted command, and does not raise another correctable objection once they are met; a changed command that is still block-listed is still `ask_user`. Objections to how well a command does its job no longer hold it back.
  - **One revision per command.** A second `revise` in a later turn, with nothing approved in between, is handled like `ask_user` instead of going back to the agent. Revisions of commands issued in the same turn do not count against each other.
  - **Notes.** An approval can carry a `note`: one line, cut at 200 characters, appended to that command's output as `Auto Permissions note: …`. The command runs either way.
  - **One retry.** A review that fails on an unusable answer (no JSON, an invalid decision) or an overloaded provider is tried once more before it counts as failed. Rate limits and timeouts are not retried.
  - **Block wording.** A blocked command's message no longer suggests getting the same result another way; it says to finish the task a way that does not need the blocked action.

  Existing reviewer lineages rebuild once after upgrade, because the reviewer prompt changed.

## 0.27.0

### Minor Changes

- Dialog-answer evidence now quotes the description of each option the user selected, read from the dialog's tool call, so the guardian sees what the user saw beside the label. Typed text never pulls in a description, even when it matches a label, and an unselected option's wording authorizes nothing.

## 0.26.0

### Minor Changes

- **The guardian reads the instruction files Pi loaded for the agent.** It takes the `AGENTS.md` / `CLAUDE.md` files Pi reports each turn, not just the working directory's. Files directly in the agent directory, or outside any git repository and the agent directory's installed packages (for example `~/repos/AGENTS.md`), are the user's policy: they name what is the user's own, can make an action routine even when it is block-listed, and can require approval. Files inside a repository or an installed package can only tighten. An untrusted project keeps only the agent directory's files. `reviewEvidence.projectInstructions` is now on by default; set it to `false` to turn the files off. `guardianPolicy` still works as the reviewer-only alternative.

  **End-to-end requests.** "Open a PR for this, merge it and deploy it" now authorizes merging the pull request the session opened for that work and running the documented deploy for it, without a prompt for each step.

## 0.25.0

### Minor Changes

- Give the guardian more context and narrow the hard denies.

  - **Shell output reaches the guardian.** Each finished shell call's evidence record ends with a head-and-tail excerpt of what it printed (about 400 characters), labelled `OUTPUT (untrusted excerpt)`. The guardian can see facts the command text hides, such as a directory not being a git repository, without the agent narrating them. Output never authorizes anything; file contents and other tools' payloads stay out.
  - **Relayed approvals from a parent hc agent.** In a herdr-core terminal, a message from the terminal that started the session is a relayed user record that authorizes exactly what it names; any other agent's hc message is context only. The parent comes from `hc get` at session start, and an unknown parent relays nothing. The guardian judges a delegating `hc send` or `hc run` like doing the action itself.
  - **Fewer hard denies.** Deleting the working directory or a parent is reviewed instead of hard-denied. The reviewer no longer treats a variable assigned in an earlier shell call as resolved: each call is a fresh shell, so a variable-target delete needs the literal path or an assignment in the same command. Every `hc send`, `hc run`, `hc keys` and `hc interrupt` is reviewed by a default rule even without `reviewAllShell`, since a child's trust in its parent's messages rests on that review; the guardian gets the session's own terminal id and asks the user when a command sends input back to it.

## 0.24.0

### Minor Changes

- Approval mode in the `/auto-permissions` menu, and multi-line deny matches go to review.

  - **Approval mode row.** The `/auto-permissions` menu has an **Approval mode** row that sets `approvalMode` (auto, careful, afk) like the other rows, with `auto` removing the key. The session it is changed from drops its own `/auto-permissions <mode>` switch, and every session refreshes its mode status at its next prompt. Unattended sessions stay afk.
  - **A deny match in a multi-line command is reviewed.** Rules match raw text, so a deny pattern could match across lines the shell runs separately: a delete on one line plus a quoted `/^##` sed address on the next matched the hard-deny **Delete of a critical path**, which nothing could lift. A deny match on a command containing a newline now goes to the guardian under that rule's label instead; single-line matches stay hard denies.

## 0.23.0

### Minor Changes

- Block-first approval modes and an allow-by-default reviewer prompt.

  - **Approval modes.** What happens when the guardian cannot approve a command (an `ask_user` verdict or a failed review) is now a per-session mode. `auto`, the new default, blocks the command with the guardian's reason so the agent keeps working and asks in its reply, falling back to a live prompt on the 3rd block in a row or the 20th in a session. `careful` prompts at once, as before. `afk` never prompts and tells the agent the user is away. Set the default with `approvalMode`, switch one session with `/auto-permissions auto|careful|afk`. Unattended sessions are always `afk`. **Behavior change:** an `ask_user` verdict no longer opens a prompt unless `approvalMode` is `careful`.
  - **Reviewer prompt.** The built-in decision table is allow-by-default with a block list (destroying state the session did not create, shared history and default branches, merges and publishing, live systems, data leaving the trust boundary, credentials, unreviewed code, anything the user said not to do). A user message naming the operation and target, or a short "yes" to an assistant request that named them, clears a block. A custom `systemPromptFile` still replaces it.

## 0.22.1

### Patch Changes

- Approval prompts now report pi as blocked on a permission (OSC 7501 program status) while they are open, so herdr-core, the Herdr app and other terminals that support program status show the session as waiting on the user instead of working. Needs pi 1.5.0 or later; older pi ignores the option.

## 0.22.0

### Minor Changes

- Opt-in `remoteAnswers`: announce open approval prompts on `auto-permissions:prompt` and accept an answer for one on `auto-permissions:answer`, so another extension can relay a prompt to another device. Off by default; nothing is emitted or accepted until it is set.

## 0.21.0

### Minor Changes

- Add unattended mode for sessions whose approval prompts nobody answers, such as Buzz driving Pi through `buzz-pi-acp`, which auto-selects the first "allow" option of every prompt. With `PI_AUTO_PERMISSIONS_UNATTENDED=1`, an `ask_user` verdict or a failed review blocks the command instead of prompting, and the agent is told to ask the user to approve the exact command in its reply and stop. The guardian is told that a later user message naming the exact operation and target is the approval, high-risk actions included, and that an assistant's claim of approval never counts. The optional `PI_AUTO_PERMISSIONS_APPROVERS` (comma-separated sender identities) limits who can approve; a list with no valid entry fails closed. Unattended sessions skip revise-first and write nothing to the evaluation log.

## 0.20.0

### Minor Changes

- Rework the approval prompt so a long command can no longer push Allow/Block off-screen. The dialog shows the command (cut to a preview past a quarter of the terminal; Ctrl+O opens the full command in a scrolling viewer inside the prompt, which matters for commands a codemode script built, since the transcript shows only the script), then the guardian's note behind a `▌` bar in a fixed strong yellow, then the options, which stay pinned while you scroll the session. The review widget steps aside while the prompt is open instead of repeating it, and a settled result's reason now carries a `▌` bar in the outcome's color.

## 0.19.0

### Minor Changes

- Make subagents revise a command before the human is interrupted, and make approval prompts work over RPC.

  - A subagent session (`PI_SUBAGENT_CHILD=1`, set by `@hank-warren/pi-agents`) is told it is a subagent: a short section appended to its system prompt says that commands needing approval pause the supervising session, so it should prefer in-scope and read-only commands and revise when asked to. On Pi 1.x the section is a named prompt section (`auto_permissions_subagent`), so it never replaces the prompt that Pi and other extensions build, such as the parent's instruction files pi-agents adds to a child.
  - In a subagent child with a UI, an `ask_user` verdict or a failed review first blocks the command with a revise-first reason instead of prompting. Issuing the same command again unchanged in a later turn escalates it to the human as an ordinary approval prompt, once: a later identical attempt is revised first again. Duplicates within the same turn, such as sibling calls or a codemode `Promise.all`, are refused too, because the model has not seen the first refusal yet. Children without a UI keep the "no interactive user" block.
  - In RPC mode the approval prompt goes through `ctx.ui.select`. Before this, every approval forwarded over RPC was silently denied, because `custom()` returns nothing there. This applies to any RPC session, not only subagents: a client that never answers the prompt now leaves the command waiting until the turn is cancelled, where it used to be denied at once.
  - The guardian's subagent section says what an `ask_user` verdict does for that child: revise first and then a human when its prompts surface in a parent, a hard block when it has no UI.
  - A revise-first refusal is recorded in the denial log and the `auto-permissions:denied` event with `"reviseFirst": true`, keeping the `decisionSource` of the verdict behind it, and the recent denials view labels it "revise first".

## 0.18.0

### Minor Changes

- Review pending guarded commands in parallel, and show the guardian the codemode script a command came from.

  - When several guarded commands are pending at once, their guardian reviews now overlap, up to the new `reviewConcurrency` setting (1–16, default 4; `1` restores fully serial reviews), also editable as **Parallel reviews** in `/auto-permissions`. Verdicts are still applied, and you are still asked, one command at a time. A codemode script running 50 guarded commands under `Promise.all` went from about 64 s of reviews to about 13 s.
  - Several `bash` calls in one assistant message are reviewed together too: the first call's handler starts the reviews of the later guarded ones, and each call uses its early review only if its input is unchanged when Pi reaches it.
  - A verdict that waited behind another command's approval prompt is reviewed again when your answer changed the evidence, so blocking one command still reaches the commands queued behind it.
  - When a codemode script ends (it returns, throws, times out or is aborted), its calls still queued, under review or waiting on an approval prompt are released at once, and an open prompt closes by itself. Pi never runs those calls, so this only removes reviews and prompts that could change nothing.
  - The guardian now sees the codemode script behind a call as an assistant-source `SCRIPT` record, finished scripts list the commands they ran, and the proposed action names its script in `issuedByScript`. A new policy section tells the guardian the script is context, never authorization, that the command under review is the literal one the script built (a `${…}` in the script is a JavaScript value, not a shell variable), and to judge a command whose prerequisite was blocked, failed or runs alongside it as if that step never happened: a delete running concurrently with its backup now comes back as a revision.
  - The review widget collapses several unsettled reviews into one summary line.

  Existing reviewer lineages rebuild once after upgrade, because the reviewer policy prompt gained the script section.

## 0.17.0

### Minor Changes

- Simplify the extension and remove features that were never used. Permission is now granted only by the config you write and by what the user says in the current session.

  Breaking changes:

  - The `convention` rule level and the `request_override` tool are removed. A legacy `"level": "convention"` rule still loads, as a `deny` rule: it blocks without review, and `.pi/trusted-ops` can no longer lift it.
  - The standing-approvals ledger is removed, along with the "Allow and stop asking about comparable commands" prompt option and the settings-menu row. Prompt decisions stay session-scoped and still survive `--continue`. Use `guardianPolicy.allow` for durable trust.
  - The reviewer `prefilter` stage is removed. Every guarded command gets the full guardian review.
  - `ui.placement: "toolRow"` is removed. Review status always renders in the widget above the editor.
  - The approval prompt's pulsing indicator is now a static warning-colored `●`.
  - The `reviewEvidence` pruning limits (`toolRecordMaxChars`, `assistantRecordMaxChars`, `compactionRecordMaxChars`, `fullRebuildKeepToolRecords`) are no longer configurable. They are fixed at their defaults.

  Configs that still set `standingApprovals`, `reviewer.prefilter`, `ui.placement` or the pruning keys load without error, and those keys are ignored. Existing reviewer lineages rebuild once after upgrade.

  Fixes:

  - `review-evals.jsonl` now rotates to `review-evals.jsonl.1` at 64 MiB, keeping one previous generation.
  - A full-rebuild tool eviction no longer rewrites injected `CUSTOM` records as `TOOL call → success`.
  - Saving `/auto-permissions` settings keeps every hand-written `reviewer` key.
  - Stale README and settings-menu text is corrected. The Enabled row now says that turning it off disables all gating, deny rules included.

## 0.16.2

### Patch Changes

- Comment-only: the docblock describing `OVERRIDE_FEEDBACK_SYSTEM_PROMPT` sat orphaned above `INJECTED_USER_MESSAGE_SYSTEM_PROMPT`; it is on the constant it describes now. No behaviour change.

## 0.16.1

### Patch Changes

- d0c46a5: Two fixes found by the live canary:

  - `/auto-permissions` → Recent denials → "Allow on retry" dispatched the retry while the settings menu was still open; the approval prompt then stacked on top of it and the composer stopped submitting until Pi was restarted. The menu now closes before the retry is sent.
  - With `ui.placement: "toolRow"`, a review waiting its turn behind another review rendered as `✗ blocked`; it now shows the queued frame.

  Internally `index.ts` was split into `classify.ts`, `guardian-reviewer.ts`, `review-display.ts`, `session-overrides.ts`, `settings-command.ts`, `prompt-select.ts` and `review-scope.ts`; the decision pipeline, prompts, log formats, session entries and events are unchanged and are now pinned by an extension-level test suite.

## 0.16.0

### Minor Changes

- c079c51: Serialize guardian-backed reviews, show a queued command instead of a blank gap, and stage `request_override`.

  Two guarded commands issued in the same assistant turn used to open two reviewer conversations at once and race for the same widget and bash review row, letting the second verdict land against the first command's display. Guardian reviews now run one at a time behind a FIFO queue. Denies, convention blocks, trusted commands, and already-approved execution never enter it, so the ordinary path is unchanged.

  Because the critical section spans the human approval prompt, a queued command now renders a `queued behind another review` row as soon as it starts waiting, and the wait is cancellable: `Esc` or a reviewer-lifecycle reset releases it immediately instead of stranding it behind a review it is no longer waiting for. An aborted waiter never lets the command behind it overtake the review still in progress.

  `request_override` activates only after a convention denial in an interactive session, so a session that is never blocked does not carry its schema. The tool stays registered for transcript replay.

## 0.15.0

### Minor Changes

- 33837be: `/auto-permissions setup` is now a pointer to the `auto-permissions-setup` skill: it dispatches the conversational setup on the keystroke and works outside TUI mode. The one-shot draft wizard (`setup-scan.ts`) is removed — a conversation can disambiguate look-alike hosts, weigh history-wide friction and back out of a bad suggestion, which a fixed accept-or-discard draft could not.

## 0.14.0

### Minor Changes

- 6e6a556: interactive setup skill (`auto-permissions-setup`), wizard proposes softDeny tiers with per-entry provenance, and a standing approvals ledger ("allow and stop asking about comparable commands") with a revoke submenu in `/auto-permissions`

## 0.13.0

### Minor Changes

- 488b4bd: Auto Permissions becomes a review-by-default competitor to Claude Code auto mode.

  **Migration note:** a fresh install (or a config with no `rules` key) now runs the built-in default ruleset — deny rules for agent-oversight bypasses and critical-path destruction, guardian review for force pushes, infrastructure destroys, credential access, and the other default groups. `"rules": []` restores the old gate-nothing behavior; an authored `rules` array is unchanged; `"$defaults"` inside an authored array splices the built-ins in.

  New in pi-auto-permissions:

  - `deny` rule level: a hard boundary that outranks every other match and cannot be cleared by `request_override`, `.pi/trusted-ops`, or user approval
  - Built-in default ruleset (9 groups) active when no `rules` key is authored, with `"$defaults"` splice support
  - `reviewAllShell`: blanket guardian review for commands no rule matches
  - `guardianPolicy`: prose trust configuration (environment / allow / softDeny / hardDeny) with four-tier precedence
  - Session-start trust snapshot: remotes captured once at session start; remotes added mid-session sit outside the trust baseline
  - Unresolvable destructive targets (`rm -rf "$VAR"` with no visible assignment) get `revise` naming the literal-path fix
  - Optional two-stage review: a stateless single-token SAFE/REVIEW prefilter (`reviewer.prefilter`) before full review, fail-closed
  - Delegated (subagent) tasks held to an explicit-intent standard; non-allowlisted custom messages become capped tool-source evidence
  - Denial ledger (`denials.jsonl`), Recent-denials + Allow-on-retry in `/auto-permissions`, an `auto-permissions:denied` event, and permission overrides that persist across session resume
  - `/auto-permissions setup`: a wizard that scans the project and recent session command strings (never user messages) and drafts `guardianPolicy.environment` entries plus trusted-ops suggestions

  pi-permission-selector: `OptionSelector` title lines now wrap to the render width instead of overflowing — an unwrapped reviewer-failure detail in the title crashed the whole session under pi-tui's width assertion.

### Patch Changes

- Updated dependencies [488b4bd]
  - @hank-warren/pi-permission-selector@1.4.1

## 0.12.1

### Patch Changes

- 895b323: Require `@hank-warren/pi-permission-selector` `^1.4.0`, the release where option
  descriptions wrap instead of being truncated. The old `^1.3.0` range resolved to
  1.4.0 only on a host that also installed a sibling asking for it; installed on
  its own, `pi-auto-permissions` could still satisfy the range with 1.3.x and
  present a silently different selector.

## 0.12.0

### Minor Changes

- 897739d: Framed approval card, fresh-session launch, and a loop-safe permission posture.

  **pi-loop**

  - The approval card is now a framed `customType` transcript block, emitted once per draft, with its choices in an action menu. It used to go out twice and neither copy was a card: `loop_propose` returned it as tool-result markdown (re-spending the objective's tokens in the model's own context) and `/loop` re-printed it as a toast.
  - `startLoop` is split into `buildLoop` and `installLoop`, and the menu gains **Start loop in a fresh session** — the loop is built in the planning session and installed in a new one, so only the objective crosses and the drafting conversation does not.
  - A loop publishes `PI_LOOP_ACTIVE=1` and `PI_LOOP_ID` on the process while active. This is a contract for other extensions, mirroring `PI_SUBAGENT_CHILD`: no import, no dependency, no RPC.
  - The autonomy posture is reconciled with it. Reshaping a command to get _around_ a permission gate stays forbidden; revising it to satisfy a concern a guardian actually stated is legitimate and bounded. The `⚠ loop blocked` detector is unchanged.

  **pi-auto-permissions**

  - While `PI_LOOP_ACTIVE=1`, an `ask_user` verdict returns the guardian's concern to the agent as a non-blocking block instead of opening a modal. A session waiting on a modal is busy, and a busy session starves a loop's continuation path — the prompt would not be answered, it would deadlock the loop until it expired. **The verdict is unchanged; only its delivery is.** The absence of a user is never authorization.
  - Revision is bounded — per concern, per gate, and by consecutive blocked attempts — after which the block names `loop_wait` instead of inviting another try. The bounds survive a compaction and a session restore.

  Detection is fail-open in both directions: with the environment variables absent, behaviour is exactly as before, and neither package requires the other.

## 0.11.1

### Patch Changes

- 3fbf632: Stop evidence truncation from re-appending the whole record. With a per-record cap of 1-3 the head share rounded up to the entire budget, leaving a zero-length tail — and `slice(-0)` is `slice(0)`, so the "truncated" record was longer than its input and carried an elision marker for text the reviewer could still read. Caps of 4 and above, including every shipped default, are unaffected.
- Updated dependencies [3fbf632]
  - @hank-warren/pi-permission-selector@1.3.0

## 0.11.0

### Minor Changes

- f93481e: add `/auto-permissions`, a settings menu for the reviewer configuration

  The reviewer model, thinking level and timeout — plus the `enabled` flag — were
  hand-edited JSON. They are the settings that change most often, and switching a
  reviewer meant opening `~/.pi/agent/pi-auto-permissions/config.json` and getting
  a provider id exactly right by memory.

  `/auto-permissions` puts those four on a settings list, with the model picked
  from the models you are actually signed in to (a configured but unavailable
  reviewer is pinned first so opening the menu can never silently drop it). A
  fifth read-only row reports where the active system prompt comes from — the
  resolved `systemPromptFile` path, or the built-in or inline prompt.

  The menu is a narrow, merging writer: it patches only `enabled` and `reviewer`
  into whatever is on disk at save time, preserving rules, prompts, evidence
  settings, log paths, unknown keys and the file's own indentation, so a
  concurrent hand-edit survives. A config that fails validation is reported and
  never rewritten. No restart is involved — the config is already re-read on every
  guarded command, and the reviewer fingerprint already covers the model and
  reasoning effort, so a save takes effect on the next command in every session.

## 0.10.0

### Minor Changes

- 0e9400e: Remove the built-in `openai-codex-auto-permissions` provider. Additional logins are now the job of `@hank-warren/pi-multi-login`, which adopts the existing credential on first run, so an existing `reviewer.provider` config keeps resolving with no edit.

  Without that package installed the reviewer provider is missing; session start now warns once naming the provider instead of leaving the first guarded command to fail with a bare "review model not found".

## 0.9.0

### Minor Changes

- 7d96995: Stop `pi-herdr-auto-title` depending on `pi-auto-permissions`.

  The pane-title extension deep-imported `guardian-transport.ts` — roughly forty lines resolving `completeSimple` through the host `ModelRuntime` so provider extensions (Anthropic OAuth shaping) apply to background model calls. Reusing it cost an entire dependency on the permissions engine: 125 kB unpacked in `node_modules`, a transitive `pi-permission-selector`, and a no-op release of the title extension every time the guardian shipped.

  The file is now duplicated byte-for-byte into both packages, and `scripts/validate.py` fails if the copies drift. `pi-herdr-auto-title` declares no dependencies at all and its tarball is unchanged apart from the added source file.

  To keep the copies identical, `resolveGuardianCompleteSimple` takes the calling package's name as a second argument and uses it in the compat-fallback warning, replacing the hardcoded `[pi-auto-permissions]` prefix. That is a breaking change only for an external deep import of `@hank-warren/pi-auto-permissions/guardian-transport.ts`; the extension's own behavior is unchanged.

### Patch Changes

- 7d96995: Make every declared dependency accurate.

  `pi-permission-selector` no longer declares a `@earendil-works/pi-coding-agent` peer dependency. It imports nothing from it — the claim was left over from 1.0.0, which removed the extension and the selector monkey patch and turned the package into a pure library.

  `pi-auto-permissions` floors `@hank-warren/pi-permission-selector` at `^1.1.0` and `pi-plan-mode` floors `@narumitw/pi-tui-kit` at `^0.49.3`, in both cases the lowest version the package is actually tested against. Neither uses a feature the old floor lacked, so nothing changes at install time under caret resolution; the ranges simply no longer claim support that nothing verifies.

  `scripts/validate.py` now enforces that a package's Pi `peerDependencies` are exactly the Pi packages its shipped sources import, in both directions.

- Updated dependencies [7d96995]
  - @hank-warren/pi-permission-selector@1.1.1

## 0.8.0

### Minor Changes

- 52ff06e: Add a dedicated `OpenAI Codex - Auto Permissions` provider with its own OAuth credential slot, allowing guardian reviews to use a separate ChatGPT account without replacing the main OpenAI Codex login.

### Patch Changes

- 312da9a: Add a pulsing warning light to interactive approval prompts so they remain visually distinct from the surrounding transcript.

## 0.7.2

### Patch Changes

- 97918ec: move the review status widget above the editor so the prompt bar no longer shifts up and down as guardian status appears and disappears

## 0.7.1

### Patch Changes

- 3a904c3: Remove the two-space indent from the review widget's guardian detail line so it aligns with the status line above it.

## 0.7.0

### Minor Changes

- ad12ad0: Rename the eval-logging prompt's block option to "Block — asking was appropriate".

  Label clarity only — the schema is unchanged (`userChoice: "block"`, `expectedDecision: "ask_user"`). A block always affirms that asking was right: the guardian has no reject verdict (its non-approve outcomes are `ask_user` and `revise`), so the only true rejection in the system is the user's at this prompt. Plain "Block" from the logging-disabled prompt still classifies identically, including for override evidence.

## 0.6.1

### Patch Changes

- cf12677: ship CHANGELOG.md in the published tarball
- Updated dependencies [cf12677]
  - @hank-warren/pi-permission-selector@1.0.1

## 0.6.0

### Minor Changes

- 500fe67: Remove the `ExtensionSelectorComponent` monkey patch; compose `OptionSelector` explicitly (spec §9.4).

  `pi-permission-selector` is now a **pure library**: it no longer registers an extension, patches nothing, and standalone installs do nothing — the reason for the major bump. `selector-patch.ts` and `index.ts` are deleted; `keys.ts` and `selector.ts` remain the frozen cross-package surface. Dialogs this repo does not own (pi's model/theme/session pickers, third-party extensions) revert to stock arrows+Enter, an accepted trade-off (spec §9.3): nothing here breaks when a pi upgrade changes selector internals.

  `pi-auto-permissions` renders both of its prompts — the guardian approval prompt and the `request_override` prompt — through `ctx.ui.custom()` with the shared `OptionSelector` from `@hank-warren/pi-permission-selector` (a new plain dependency), instead of `ctx.ui.select` plus the global patch. Behavior is preserved: numbered options with `1`–`9` hotkeys, Tab-to-comment on the approval prompt (the note is still delivered as a steering user message, now by pi-auto-permissions itself), exact legacy option strings for `classifyPromptChoice`, and Herdr blocked-state bracketing. Cancellation semantics match `ctx.ui.select`: Esc, abort of the prompt signal, and a host that cannot render custom UI all resolve `undefined`, which every caller treats as deny/cancel — never allow.

### Patch Changes

- Updated dependencies [500fe67]
  - @hank-warren/pi-permission-selector@1.0.0

## 0.5.1

### Patch Changes

- 67abcf5: document the optional `HERDR_ENV` herdr pane blocked indicator
