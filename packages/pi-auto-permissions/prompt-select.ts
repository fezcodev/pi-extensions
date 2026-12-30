import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { OptionSelector } from "@hank-warren/pi-permission-selector/selector.ts";
import { ApprovalPrompt, type ApprovalPromptContent, approvalConfirmMessage, approvalPromptText } from "./approval-prompt.js";
import { promptsShowInTerminal } from "./subagent-context.js";

/**
 * Tell Herdr this pane is waiting on a human, so a supervising agent can see
 * the block instead of reading a stalled turn as progress. No-op outside Herdr.
 */
export function setHerdrBlocked(pi: ExtensionAPI, active: boolean, label?: string): void {
  if (process.env.HERDR_ENV !== "1") return;
  pi.events.emit("herdr:blocked", active ? { active: true, label } : { active: false });
}

/**
 * Render an approval prompt — an `ApprovalPrompt` wrapping the shared
 * `OptionSelector` — through `ctx.ui.custom()` (non-overlay, so it swaps into
 * the editor area exactly where `ctx.ui.select` used to render).
 *
 * Cancellation parity with `ctx.ui.select` — all of these resolve
 * `undefined`, which every caller must treat as deny/cancel, never allow:
 * - Esc (`OptionSelector.onCancel`)
 * - `signal` abort (listener calls `done(undefined)`; pi's `done` is
 *   idempotent and performs its own teardown, so nothing else is needed)
 * - a host that reports `hasUI` but cannot render custom components
 *
 * In RPC mode (`hasUI` is true but `custom()` returns undefined) the client
 * renders the prompt, as a `ctx.ui.confirm`: clients treat that as an approval.
 * T3 Code shows its message verbatim and keeps other agents from answering it,
 * where a `select` is a question to it, rendered as Markdown and open to them.
 * Only `true` allows. A client's dismissal is `false` too, so it counts as Block.
 *
 * A subagent child under a terminal parent uses `ctx.ui.select` with the
 * terminal's options, which the parent shows in its own dialog.
 *
 * A Tab-typed note is delivered to the agent as a steering user message,
 * matching what the retired `ExtensionSelectorComponent` monkey patch in
 * pi-permission-selector did.
 *
 * `blocked` makes pi report the prompt as program status (OSC 7501), which
 * `ctx.ui.select` does on its own and `custom()` does only when asked; that is
 * how herdr-core and the Herdr app see a pane waiting on a human. Both paths
 * report kind `permission`: `select()` would default to `question`. RPC
 * requests do not carry `blockedKind` yet (pi 1.6.1), so the RPC client
 * still picks its own kind.
 */
export function promptSelect(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  content: ApprovalPromptContent,
  values: string[],
  signal: AbortSignal,
  /** Receives a function that settles this prompt with a choice, as a keypress would (remote answers). */
  onAnswerable?: (answer: (choice: string) => boolean) => void,
): Promise<string | undefined> {
  if (ctx.mode === "rpc" && !promptsShowInTerminal()) {
    return ctx.ui
      .confirm(content.header, approvalConfirmMessage(content), { signal, blockedKind: "permission" })
      .then((allowed) => (allowed === true ? "Allow" : signal.aborted ? undefined : "Block"));
  }
  if (ctx.mode === "rpc") {
    return ctx.ui.select(approvalPromptText(content), values, { signal, blockedKind: "permission" });
  }
  return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
    let finished = false;
    const onAbort = () => finish(undefined);
    const finish = (result: string | undefined): boolean => {
      if (finished) return false;
      finished = true;
      signal.removeEventListener("abort", onAbort);
      done(result);
      return true;
    };
    onAnswerable?.((choice) => finish(choice));
    const selector = new OptionSelector({
      options: values.map((value) => ({ value, label: value })),
      allowComment: true,
      theme,
      onSelect: (option, comment) => {
        if (comment) {
          try {
            pi.sendUserMessage(comment, { deliverAs: "steer" });
          } catch {
            // Never let note delivery break the approval flow.
          }
        }
        finish(option.value);
      },
      onCancel: () => finish(undefined),
      requestRender: () => tui.requestRender(),
    });
    signal.addEventListener("abort", onAbort, { once: true });
    // `done` before the factory resolves is safe: pi marks the dialog closed
    // and never mounts the component.
    if (signal.aborted) onAbort();
    return new ApprovalPrompt({
      content,
      selector,
      theme,
      terminalRows: () => tui.terminal.rows,
      requestRender: () => tui.requestRender(),
    });
  }, { blocked: { kind: "permission", message: content.header } });
}
