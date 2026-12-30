import { createReviewLimiter, createReviewQueue } from "./review-queue.js";
import * as PiCodingAgent from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadAutoPermissionsConfig, type ApprovalMode, type AutoPermissionsConfig } from "./config.js";
import {
  AFK_PERMISSIONS_PROMPT,
  AFK_PROMPT_SECTION,
  afkBlockReason,
  ReviseStreak,
  approvalModeStatus,
  autoBlockReason,
  BlockCounter,
} from "./approval-mode.js";
import {
  appendDenialRecord,
  buildDenialRecord,
  type DenialSource,
  type DenialVerdict,
} from "./denial-log.js";
import {
  appendPromptEvaluation,
  classifyPromptChoice,
  expectedDecisionForChoice,
  permissionPromptOptions,
  type PromptEvaluationUserChoice,
} from "./evaluation-log.js";
import { REVIEWER_FILE_GATE, type Gate } from "./gates.js";
import { commandNamesReviewerFile, describeReviewerFileWrite, reviewerFileAt, reviewerFiles } from "./policy-file.js";
import { classifyCommand } from "./classify.js";
import type { PermissionVerdict, ReviewEvidenceRecord } from "./review.js";
import { OutputMemory } from "./output-memory.js";
import { promptSelect, setHerdrBlocked } from "./prompt-select.js";
import { RemotePrompts, type RemotePromptHandle } from "./remote-answers.js";
import { createReviewDisplay, defaultReviewerLabel } from "./review-display.js";
import { createSessionOverrides } from "./session-overrides.js";
import { createGuardianReviewer, isRetryableReviewFailure } from "./guardian-reviewer.js";
import { createFastReviewer, isFastReviewEligible, type FastReviewResult } from "./fast-reviewer.js";
import { appendFastShadowRecord, buildFastActiveRecord, buildFastShadowRecord } from "./fast-shadow-log.js";
import { detectHcTerminal, hcTerminalFromEnv, type HcTerminal } from "./hc-terminal.js";
import type { InstructionFile } from "./instruction-files.js";
import { registerSettingsCommand } from "./settings-command.js";
import type { BlockResult, ReviewScope, ReviewTarget } from "./review-scope.js";
import { detectSubagentContext } from "./subagent-context.js";
import {
  detectUnattended,
  UNATTENDED_PERMISSIONS_PROMPT,
  UNATTENDED_PROMPT_SECTION,
  unattendedBlockReason,
} from "./unattended.js";
import type { ReviewDisplayState } from "./widget-status.js";

/**
 * How one gated command ends: what the user is shown, what the denial log and
 * the `auto-permissions:denied` event record, and what the agent is told.
 *
 * Every ending goes through `settle`, so the three can never disagree — the
 * bug that shape exists to prevent is a denial recorded with one reason and
 * displayed with another.
 */
interface ReviewOutcome {
  /** Absent for the mechanical rules, which decide without ever rendering. */
  display?: ReviewDisplayState;
  /** Shown under the status line; defaults to `reason`. */
  detail?: string;
  /** Suppress the second `▌` detail line (used when metadata is rendered inline on line 1). */
  omitDetail?: boolean;
  /** Optional status glyph override (e.g. `⚡`). */
  glyph?: string;
  /** Optional muted inline metadata suffix on line 1. */
  meta?: string;
  /** Present together with `source` when this ending is a recorded denial. */
  verdict?: DenialVerdict;
  source?: DenialSource;
  /** The reason recorded, and by default the one displayed. */
  reason: string;
  /** What the agent is told; absent means the command runs. */
  block?: string;
  /** A subagent's revise-first refusal, marked so the denial log tells it from a guardian revise. */
  reviseFirst?: boolean;
}

const PROJECT_CONFIG_DIR_NAME = (PiCodingAgent as { CONFIG_DIR_NAME?: string }).CONFIG_DIR_NAME ?? ".pi";

function loadTrustedGroups(cwd: string): Set<string> {
  const groups = new Set<string>();
  try {
    const content = readFileSync(join(cwd, PROJECT_CONFIG_DIR_NAME, "trusted-ops"), "utf8");
    for (const line of content.split("\n")) {
      const value = line.trim();
      if (value && !value.startsWith("#")) groups.add(value);
    }
  } catch {
    // Missing or unreadable means no trusted groups.
  }
  return groups;
}

function denyReason(gate: Gate): string {
  return `Blocked by policy: ${gate.label}\n\n${gate.message ?? "This operation is denied by rule."}\n\nThis is a deny rule: it cannot be overridden by trusted groups or user approval. Choose a different approach.`;
}

/**
 * Appended to a subagent child's system prompt. A child that does have a UI
 * (an RPC child whose prompts surface in the parent) still costs the human an
 * interruption per prompt, so it is told to revise before it escalates.
 */
/** The system prompt section that carries SUBAGENT_PERMISSIONS_PROMPT on Pi versions with a structured prompt. */
export const SUBAGENT_PROMPT_SECTION = "auto_permissions_subagent";

export const SUBAGENT_PERMISSIONS_PROMPT = `## Auto Permissions (subagent)
You are running as a subagent. Bash commands that Auto Permissions cannot approve on its own need a human, and asking one pauses the supervising session until they answer. Prefer commands that stay inside your task and working directory, and read-only alternatives where they answer the question. When Auto Permissions asks you to revise a command, change the approach instead of retrying it; re-run a command unchanged only when it is genuinely required and a human should decide.`;

/** What a subagent is told the first time a command would need human approval. */
export function subagentReviseFirstReason(gateLabel: string, reason: string): string {
  return `${gateLabel} needs human approval: ${reason}\nYou are a subagent: asking the human pauses the supervising session until they answer. Revise first: get the same result with a command that stays inside your task and working directory (read-only, a narrower target, local instead of remote). If this exact command is genuinely required, run it again unchanged and the request goes to the human.`;
}

function reviewCancelledResult(): BlockResult {
  return { block: true, reason: "Auto Permissions review cancelled" };
}

function withLifecycle(signal: AbortSignal | undefined, lifecycle: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, lifecycle]) : lifecycle;
}

/**
 * Settle with `promise`, or reject as soon as `signal` aborts. The promise is
 * left to finish on its own; its outcome is then ignored.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Aborts when the turn ends or, for a codemode call, when its script does. */
function callSignalOf(scope: ReviewScope): AbortSignal | undefined {
  const { ctx, callSignal } = scope;
  if (!callSignal) return ctx.signal;
  return ctx.signal ? AbortSignal.any([ctx.signal, callSignal]) : callSignal;
}

/** How one guardian review ended, before its verdict is applied. */
type ReviewAttempt =
  | {
    kind: "verdict";
    verdict: PermissionVerdict;
    evidenceKeys: string[];
    fastApproval?: { model: string; pct: number; ms: number };
  }
  | { kind: "failed"; reason: string; evidenceKeys: string[] }
  | { kind: "cancelled" };

/**
 * A verdict whose evidence changed while it waited (the user answered another
 * command's prompt, a tool result landed) is reviewed again before it is
 * applied. Bounded so evidence that never settles cannot loop forever: the
 * last review runs holding the decision slot, so no other prompt can be
 * answered while it runs, which is the staleness window a lone review has
 * always had.
 */
const MAX_REVIEWS_PER_COMMAND = 3;

/** How many finished call ids are remembered for calls a script left behind. */
const MAX_FINISHED_CALLS = 1024;

/** Abort reason for an early review replaced by a fresh one for the same call. */
const SUPERSEDED_REVIEW = "auto-permissions: superseded review";

/** A review started early for a later bash call in the same assistant message. */
interface SiblingReview {
  scope: ReviewScope;
  input: string;
  gateLabel: string;
  attempt: Promise<ReviewAttempt>;
  controller: AbortController;
}

interface AssistantToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

function isBashTool(name: string): boolean {
  return name === "bash" || name.endsWith(".bash");
}

/**
 * A file tool's edit or write to the reviewer's own policy or config: the file
 * it changes, and the text it is shown and recorded under; undefined for any
 * other call.
 */
function reviewerFileWrite(toolName: string, input: unknown, cwd: string): { file: string; text: string } | undefined {
  const base = toolName.slice(toolName.lastIndexOf(".") + 1);
  if (base !== "edit" && base !== "write") return undefined;
  const path = (input as { path?: unknown } | undefined)?.path;
  if (typeof path !== "string") return undefined;
  const files = reviewerFiles();
  const which = reviewerFileAt(path, cwd, files);
  if (!which) return undefined;
  return { file: files[which], text: describeReviewerFileWrite(toolName, path, input, files[which]) };
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

function assistantToolCalls(message: unknown): AssistantToolCall[] {
  const candidate = message as { role?: unknown; content?: unknown } | undefined;
  if (candidate?.role !== "assistant" || !Array.isArray(candidate.content)) return [];
  return candidate.content.flatMap((block) => {
    const call = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown } | undefined;
    return call?.type === "toolCall" && typeof call.id === "string" && typeof call.name === "string"
      ? [{ id: call.id, name: call.name, arguments: call.arguments }]
      : [];
  });
}

export default function autoPermissionsExtension(pi: ExtensionAPI) {
  const overrides = createSessionOverrides(pi);
  // Opt-in (`remoteAnswers`); with it off no prompt registers, so answers are ignored.
  const remotePrompts = new RemotePrompts(pi);
  remotePrompts.listen();
  let trustedGroups = new Set<string>();
  // Set per session: a subagent child (PI_SUBAGENT_CHILD=1) revises before it
  // asks. `reviseFirst` maps each command it was told to revise to the turn
  // it was told in; issuing it again unchanged in a *later* turn escalates it
  // to the human, once: the entry goes with it. Same-turn duplicates (sibling calls, codemode Promise.all)
  // are refused too, since the model has not yet seen the first refusal.
  let subagentSession = false;
  // Set per session: PI_AUTO_PERMISSIONS_UNATTENDED=1 means nobody answers
  // prompts (an ACP bridge auto-allows them), so ask_user blocks instead.
  let unattendedSession = false;
  // Set by `/auto-permissions <mode>` for this session; otherwise the config default applies.
  let sessionApprovalMode: ApprovalMode | undefined;
  // Set per session: the hc terminal this session runs in and its parent, for relayed messages.
  // The id is known at once; the parent arrives with hcLookup, which every bash call awaits.
  let hcTerminal: HcTerminal | undefined;
  let hcLookup: Promise<void> | undefined;
  const blocks = new BlockCounter();
  const revisions = new ReviseStreak();
  /** Notes on approved calls, waiting for the call's result to carry them to the agent. */
  const approvalNotes = new Map<string, string>();
  let turnGeneration = 0;
  const reviseFirst = new Map<string, number>();
  let lastConfigError: string | undefined;
  let lastEvaluationLogError: string | undefined;
  // Guardian calls run in parallel up to config.reviewConcurrency; applying
  // verdicts and prompting the user stay one command at a time.
  const reviewSlots = createReviewLimiter();
  const decisionQueue = createReviewQueue();
  // Pi runs tool_call handlers for one assistant message's calls one after
  // another, so the later bash calls' reviews are started early from here.
  let lastAssistantCalls: AssistantToolCall[] = [];
  const siblingReviews = new Map<string, SiblingReview>();
  // One controller per tool call (a codemode script) that has made bash calls,
  // aborted when Pi reports that call finished: its pending calls can no
  // longer run, so their reviews and prompts are released.
  const scriptsEnded = new Map<string, AbortController>();
  // Calls that already finished, newest last. A script can end before Pi runs
  // the tool_call hook of a call it fired without awaiting, and with sequential
  // tool execution that hook can run after the turn is over, so this outlives
  // the turn. Bounded: only a recently finished call can still have one pending.
  const finishedCalls = new Set<string>();
  // Nested call id → the model-issued call it descends from, so a call made
  // several levels down still names the script whose SCRIPT record it shares.
  const scriptRoots = new Map<string, string>();

  function rememberFinished(toolCallId: string): void {
    finishedCalls.delete(toolCallId);
    finishedCalls.add(toolCallId);
    if (finishedCalls.size > MAX_FINISHED_CALLS) {
      finishedCalls.delete(finishedCalls.values().next().value!);
    }
  }

  function callEndedSignal(toolCallId: string): AbortSignal {
    if (finishedCalls.has(toolCallId)) return AbortSignal.abort();
    let controller = scriptsEnded.get(toolCallId);
    if (!controller) {
      controller = new AbortController();
      scriptsEnded.set(toolCallId, controller);
    }
    return controller.signal;
  }

  /**
   * Aborts when the call that made this one ends, or the script at the top of
   * the chain does: a tool in between may keep awaiting this call after its
   * script has gone.
   */
  function scriptEndedSignal(parentToolCallId: string, scriptToolCallId: string): AbortSignal {
    const parent = callEndedSignal(parentToolCallId);
    return scriptToolCallId === parentToolCallId
      ? parent
      : AbortSignal.any([parent, callEndedSignal(scriptToolCallId)]);
  }

  function endScripts(): void {
    for (const controller of scriptsEnded.values()) controller.abort();
    scriptsEnded.clear();
  }
  // The session is active exactly while the reviewer lifecycle is unaborted:
  // session_shutdown aborts it, session_start synchronously aborts and replaces
  // it, and nothing else touches it.
  let instructionFiles: readonly InstructionFile[] | undefined;
  const outputs = new OutputMemory();
  const reviewer = createGuardianReviewer({
    overrides,
    hcTerminal: () => hcTerminal,
    instructionFiles: () => instructionFiles,
    relatedOutput: (command) => outputs.relatedTo(command),
  });
  const fastReviewer = createFastReviewer();
  const display = createReviewDisplay({ isSessionActive: () => !reviewer.lifecycleSignal.aborted });

  /**
   * Record a non-approved outcome: a `pi.events` emit (the PermissionDenied
   * hook equivalent) always, plus a denial-log line when enabled. Never blocks
   * the decision itself.
   */
  function recordDenial(
    scope: ReviewScope,
    verdict: DenialVerdict,
    reason: string,
    decisionSource: DenialSource,
    reviseFirst = false,
  ): void {
    const { ctx, config, gate, command, target } = scope;
    try {
      pi.events.emit("auto-permissions:denied", {
        tool: target.toolName,
        command,
        gate: gate.label,
        group: gate.group,
        verdict,
        reason,
        decisionSource,
        ...(reviseFirst ? { reviseFirst: true } : {}),
      });
    } catch {
      // Event fan-out is observability, never part of the decision.
    }
    if (!config.denialLog.enabled) return;
    try {
      appendDenialRecord(config.denialLog.path, buildDenialRecord({
        sessionId: ctx.sessionManager.getSessionId(),
        cwd: ctx.cwd,
        tool: target.toolName,
        gate: { label: gate.label, group: gate.group },
        command,
        verdict,
        reason,
        decisionSource,
        reviseFirst,
      }));
    } catch {
      // The denial log is best-effort observability.
    }
  }

  /** The one place a decision is recorded, rendered and returned. */
  function settle(scope: ReviewScope, outcome: ReviewOutcome): BlockResult | undefined {
    if (outcome.verdict && outcome.source) {
      recordDenial(scope, outcome.verdict, outcome.reason, outcome.source, outcome.reviseFirst === true);
    }
    if (outcome.display) {
      const detail = outcome.omitDetail ? undefined : (outcome.detail ?? outcome.reason);
      display.show(scope, outcome.display, detail, true, {
        ...(outcome.glyph ? { glyph: outcome.glyph } : {}),
        ...(outcome.meta ? { meta: outcome.meta } : {}),
      });
    }
    return outcome.block === undefined ? undefined : { block: true, reason: outcome.block };
  }

  function currentConfig(ctx?: ExtensionContext): AutoPermissionsConfig {
    try {
      const config = loadAutoPermissionsConfig();
      lastConfigError = undefined;
      return config;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastConfigError) {
        lastConfigError = message;
        console.error(`[pi-auto-permissions] invalid config: ${message}`);
        ctx?.ui.notify(`Auto Permissions config error: ${message}`, "warning");
      }
      throw new Error(`Auto Permissions configuration is invalid: ${message}`);
    }
  }

  /**
   * The dedicated `openai-codex-auto-permissions` login used to be registered
   * here. It now belongs to @hank-warren/pi-multi-login, which adopts the
   * existing credential, so an existing reviewer config keeps working — but only
   * if that package is installed. Say so once per session instead of letting the
   * first guarded command fail with a bare "review model not found".
   */
  function warnAboutMissingReviewerProvider(ctx: ExtensionContext, config: AutoPermissionsConfig): void {
    const provider = config.reviewer?.provider;
    if (!provider || ctx.modelRegistry.getProvider(provider)) return;

    const message =
      `reviewer provider "${provider}" is not registered. Install @hank-warren/pi-multi-login to` +
      ` provide additional logins such as this one, or point reviewer.provider at a signed-in provider.`;
    console.warn(`[pi-auto-permissions] ${message}`);
    ctx.ui.notify(`Auto Permissions: ${message}`, "warning");
  }

  function reviewCancelled(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true;
  }

  /**
   * A cancelled turn resets the reviewer lineage. A codemode script ending
   * does not: the reviewer conversation is intact, and dropping it would make
   * the next reviews start cold.
   */
  function discardLineageIfTurnCancelled(scope: ReviewScope): void {
    if (reviewCancelled(scope.ctx.signal)) {
      reviewer.discardLineage();
      fastReviewer.reset();
    }
  }

  function recordFastShadow(
    scope: ReviewScope,
    fastResult: FastReviewResult,
    guardianAttempt: Exclude<ReviewAttempt, { kind: "cancelled" }>,
  ): void {
    const cfg = scope.config.fastReviewer;
    if (!cfg || cfg.mode !== "shadow" || !cfg.shadowLog.enabled) return;
    if (fastResult.kind === "cancelled") return;
    try {
      appendFastShadowRecord(cfg.shadowLog.path, buildFastShadowRecord({
        sessionId: scope.ctx.sessionManager.getSessionId(),
        cwd: scope.ctx.cwd,
        tool: scope.target.toolName,
        gate: { label: scope.gate.label, group: scope.gate.group },
        command: scope.command,
        fast: {
          provider: cfg.provider,
          model: cfg.model,
          wouldApprove: fastResult.kind === "approve",
          ms: fastResult.ms,
          ...(fastResult.pApprove !== undefined ? { pApprove: fastResult.pApprove } : {}),
          ...(fastResult.flags !== undefined ? { flags: fastResult.flags } : {}),
          ...(fastResult.kind === "escalate" && fastResult.error !== undefined ? { error: fastResult.error } : {}),
        },
        guardian: guardianAttempt.kind === "verdict"
          ? { decision: guardianAttempt.verdict.decision, reason: guardianAttempt.verdict.reason }
          : { decision: "failed", reason: guardianAttempt.reason },
      }));
    } catch {
      // Shadow logging is best-effort observability.
    }
  }

  /** One line for each review while the fast tier decides, so that its limits can be judged by numbers. */
  function recordFastActive(
    scope: ReviewScope,
    fastResult: Exclude<FastReviewResult, { kind: "cancelled" }> | undefined,
    attempt: Exclude<ReviewAttempt, { kind: "cancelled" }>,
    guardianMs: number,
  ): void {
    const cfg = scope.config.fastReviewer;
    if (cfg?.mode !== "active" || !cfg.shadowLog.enabled) return;
    try {
      appendFastShadowRecord(cfg.shadowLog.path, buildFastActiveRecord({
        sessionId: scope.ctx.sessionManager.getSessionId(),
        toolCallId: scope.target.toolCallId,
        gate: scope.gate,
        config: cfg,
        fast: fastResult,
        guardian: fastResult?.kind === "approve"
          ? undefined
          : { decision: attempt.kind === "verdict" ? attempt.verdict.decision : "failed", ms: guardianMs },
      }));
    } catch {
      // As the shadow log: best-effort observability.
    }
  }

  function cancelledAfterAwait(scope: ReviewScope, lifecycleSignal: AbortSignal): BlockResult | undefined {
    if (reviewer.isStale(lifecycleSignal)) return reviewCancelledResult();
    if (!reviewCancelled(callSignalOf(scope))) return undefined;
    discardLineageIfTurnCancelled(scope);
    display.clear(scope);
    return reviewCancelledResult();
  }

  function logPromptEvaluation(
    scope: ReviewScope,
    detail: string,
    relevantContext: ReviewEvidenceRecord[],
    decisionSource: "guardian" | "review_failure",
    userChoice: PromptEvaluationUserChoice,
  ): void {
    const { ctx, config, gate, command, target } = scope;
    if (!config.evaluationLog.enabled) return;
    try {
      const userRequest = relevantContext
        .filter((record) => record.source === "user")
        .map((record) => record.text)
        .join("\n");
      appendPromptEvaluation(config.evaluationLog.path, {
        version: 2,
        timestamp: new Date().toISOString(),
        sessionId: ctx.sessionManager.getSessionId(),
        cwd: ctx.cwd,
        tool: target.toolName,
        gate: { label: gate.label, group: gate.group },
        userRequest,
        command,
        relevantContext,
        actualDecision: "ask_user",
        actualReason: detail,
        decisionSource,
        userChoice,
        expectedDecision: expectedDecisionForChoice(userChoice),
      });
      lastEvaluationLogError = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastEvaluationLogError) {
        lastEvaluationLogError = message;
        console.error(`[pi-auto-permissions] could not append evaluation log: ${message}`);
        ctx.ui.notify("Auto Permissions could not append its evaluation log.", "warning");
      }
    }
  }

  /** Unattended sessions are always `afk`: their prompts are auto-answered by the host. */
  function approvalModeOf(config: AutoPermissionsConfig): ApprovalMode {
    if (unattendedSession) return "afk";
    return sessionApprovalMode ?? config.approvalMode;
  }

  async function askUser(
    scope: ReviewScope,
    detail: string,
    lifecycleSignal: AbortSignal,
    decisionSource: "guardian" | "review_failure",
    escalation?: string,
  ): Promise<BlockResult | undefined> {
    const { ctx, config, gate, command } = scope;
    const signal = callSignalOf(scope);
    const lifecycleStale = () => reviewer.isStale(lifecycleSignal);
    const promptSignal = withLifecycle(signal, lifecycleSignal);
    const cancelled = reviewCancelledResult;
    if (lifecycleStale() || reviewCancelled(signal)) {
      if (!lifecycleStale()) discardLineageIfTurnCancelled(scope);
      return cancelled();
    }
    display.show(scope, "ask_user", detail);
    if (unattendedSession) {
      return settle(scope, {
        display: "blocked",
        verdict: "block",
        source: decisionSource,
        reason: detail,
        block: unattendedBlockReason(gate.label, detail),
      });
    }
    if (!ctx.hasUI) {
      return settle(scope, {
        display: "blocked",
        verdict: "block",
        source: decisionSource,
        reason: detail,
        block: `${gate.label} requires user approval: ${detail}\nThis session has no interactive user to ask. Prefer an approach that avoids the gated operation, or report this blocker in your final output instead of retrying the same command.`,
      });
    }

    const evaluationContext = config.evaluationLog.enabled ? reviewer.collectEvidence(scope) : [];
    setHerdrBlocked(pi, true, gate.label);
    const content = {
      header: `${gate.label} — Auto Permissions needs approval${escalation ? ` (${escalation})` : ""}`,
      command,
      noteLabel: decisionSource === "guardian" ? "Guardian" : "Review failed",
      note: detail,
      inTranscript: scope.target.scriptToolCallId === undefined,
    };
    const options = permissionPromptOptions(config.evaluationLog.enabled);
    // RPC prompts render in another process (a subagent's parent), which owns answering them.
    let remote: RemotePromptHandle | undefined;
    if (config.remoteAnswers && ctx.mode !== "rpc") {
      remote = remotePrompts.begin({
        gate: gate.label,
        header: content.header,
        command,
        noteLabel: content.noteLabel,
        note: detail,
        options,
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
      });
    }
    let choice: string | undefined;
    try {
      try {
        choice = await promptSelect(pi, ctx, content, options, promptSignal, remote?.attach);
      } catch (error) {
        if (!lifecycleStale() && !reviewCancelled(signal)) throw error;
        if (!lifecycleStale()) discardLineageIfTurnCancelled(scope);
        return cancelled();
      }
      const cancelledResult = cancelledAfterAwait(scope, lifecycleSignal);
      if (cancelledResult) return cancelledResult;
      const classification = classifyPromptChoice(choice);
      // Feed the user's decision back to the guardian as session-scoped
      // user-source evidence. review_failure prompts are excluded: their
      // "concern" is an infrastructure error, not a guardian judgment.
      if (decisionSource === "guardian" && classification) {
        overrides.recordPromptDecision(gate, command, classification, detail, reviewer.lastEvidenceKey);
      }
      if (classification?.userChoice) {
        logPromptEvaluation(scope, detail, evaluationContext, decisionSource, classification.userChoice);
      }
      if (classification?.allowsExecution) {
        blocks.approved();
        revisions.approved();
        return settle(scope, { display: "approved", reason: "approved by user" });
      }
      return settle(scope, {
        display: "blocked",
        detail: "blocked by user",
        verdict: "block",
        source: decisionSource === "guardian" ? "user" : "review_failure",
        reason: detail,
        block: "Blocked by user",
      });
    } finally {
      remote?.close(choice);
      if (!lifecycleStale()) setHerdrBlocked(pi, false);
    }
  }

  function evidenceKeys(scope: ReviewScope): string[] {
    return reviewer.collectEvidence(scope).map((record) => record.key);
  }

  /**
   * One guardian review, run as soon as a review slot is free. Never applies
   * the verdict: that waits for the decision slot in `decide`.
   *
   * `abandon` is set for a sibling review started early. Aborting it drops the
   * verdict; its row is cleared too, unless the abort reason is
   * `SUPERSEDED_REVIEW`, meaning a fresh review for the same call owns the row.
   */
  async function runReview(
    scope: ReviewScope,
    input: Record<string, unknown>,
    lifecycleSignal: AbortSignal,
    abandon?: AbortSignal,
  ): Promise<ReviewAttempt> {
    const { ctx, config } = scope;
    const lifecycleStale = () => reviewer.isStale(lifecycleSignal);
    const abandoned = () => abandon?.aborted === true;
    const drop = (): ReviewAttempt => {
      if (!lifecycleStale() && abandon?.reason !== SUPERSEDED_REVIEW) display.clear(scope);
      return { kind: "cancelled" };
    };
    const callSignal = callSignalOf(scope);
    const slotSignal = AbortSignal.any([
      lifecycleSignal,
      ...(callSignal ? [callSignal] : []),
      ...(abandon ? [abandon] : []),
    ]);
    if (reviewSlots.wouldWait(config.reviewConcurrency)) display.show(scope, "queued");
    let releaseSlot: () => void;
    try {
      releaseSlot = await reviewSlots.acquire(config.reviewConcurrency, slotSignal);
    } catch {
      return drop();
    }
    try {
      if (lifecycleStale() || reviewCancelled(callSignal) || abandoned()) return drop();
      const stop = scope.callSignal && abandon
        ? AbortSignal.any([scope.callSignal, abandon])
        : scope.callSignal ?? abandon;
      const fastEligible = isFastReviewEligible(scope);
      const fastCfg = config.fastReviewer;
      const fastMode = fastCfg?.mode;
      const fastLabel = fastCfg ? `${fastCfg.provider}/${fastCfg.model}` : undefined;

      let attempt: ReviewAttempt | undefined;
      let shadowFastPromise: Promise<FastReviewResult> | undefined;
      let activeFast: Exclude<FastReviewResult, { kind: "cancelled" }> | undefined;
      let guardianMs = 0;

      if (fastEligible && fastCfg && fastMode === "active" && fastLabel) {
        display.show(scope, "waiting", undefined, false, { reviewer: fastLabel });
        let prepared;
        try {
          prepared = reviewer.prepareReview(scope, input);
        } catch (error) {
          reviewer.discardLineage();
          attempt = {
            kind: "failed",
            reason: error instanceof Error ? error.message : String(error),
            evidenceKeys: evidenceKeys(scope),
          };
        }
        if (prepared) {
          const fastResult = await fastReviewer.review(scope, prepared, lifecycleSignal, stop);
          if (fastResult.kind === "cancelled" || lifecycleStale() || reviewCancelled(callSignal) || abandoned()) {
            return drop();
          }
          activeFast = fastResult;
          if (fastResult.kind === "approve") {
            const pct = Math.round(fastResult.pApprove * 100);
            attempt = {
              kind: "verdict",
              verdict: { decision: "approve", reason: `${fastCfg.model} · ${pct}% · ${fastResult.ms}ms` },
              evidenceKeys: prepared.evidenceKeys,
              fastApproval: { model: fastCfg.model, pct, ms: fastResult.ms },
            };
          }
        }
      } else if (fastEligible && fastMode === "shadow" && fastLabel) {
        display.show(scope, "waiting", undefined, false, {
          reviewer: `${defaultReviewerLabel(scope)} + ${fastLabel} (shadow)`,
        });
        try {
          const prepared = reviewer.prepareReview(scope, input);
          shadowFastPromise = fastReviewer.review(scope, prepared, lifecycleSignal, stop);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          shadowFastPromise = Promise.resolve({ kind: "escalate", reason, error: reason, ms: 0 });
        }
      }

      if (!attempt) {
        // Show the full guardian label (in shadow mode the combined label is already displayed).
        if (!(fastEligible && fastMode === "shadow" && fastLabel)) {
          display.show(scope, "waiting");
        }
        // Collected synchronously right before the review collects the same
        // stream, so the keys describe exactly what the guardian judged.
        const keys = evidenceKeys(scope);
        const guardianFrom = Date.now();
        try {
          // The reviewer already follows the turn signal. A codemode call whose
          // script ended, or an early review nobody will take, cancels its
          // request and gives its slot back at once.
          const once = () => {
            const review = reviewer.review(scope, input, stop);
            return stop ? untilAborted(review, stop) : review;
          };
          let verdict: PermissionVerdict;
          try {
            verdict = await once();
          } catch (error) {
            // One more try when the failure is the kind a second request fixes.
            if (!isRetryableReviewFailure(error) || lifecycleStale() || reviewCancelled(callSignal) || abandoned()) throw error;
            verdict = await once();
          }
          if (!lifecycleStale() && reviewCancelled(ctx.signal)) {
            reviewer.discardLineage();
            fastReviewer.reset();
          }
          attempt = { kind: "verdict", verdict, evidenceKeys: keys };
        } catch (error) {
          attempt = { kind: "failed", reason: error instanceof Error ? error.message : String(error), evidenceKeys: keys };
        }
        guardianMs = Date.now() - guardianFrom;
      }

      if (lifecycleStale() || reviewCancelled(callSignal) || abandoned()) {
        shadowFastPromise?.catch(() => undefined);
        return drop();
      }
      if (attempt.kind !== "cancelled") recordFastActive(scope, activeFast, attempt, guardianMs);
      if (shadowFastPromise && attempt.kind !== "cancelled") {
        const fastResult = await shadowFastPromise;
        if (!lifecycleStale() && !reviewCancelled(callSignal) && !abandoned()) {
          recordFastShadow(scope, fastResult, attempt);
        }
      }
      if (lifecycleStale() || reviewCancelled(callSignal) || abandoned()) return drop();
      // An early sibling review now waits for Pi to reach its call.
      if (abandon) display.show(scope, "queued");
      return attempt;
    } finally {
      releaseSlot();
    }
  }

  /**
   * In a subagent with a UI, the first time a command would go to the human it
   * is refused with a revise-first reason instead. Same-turn duplicates are
   * refused too; an unchanged retry in a later turn returns undefined, and the
   * caller asks the human.
   */
  function reviseFirstBlock(
    scope: ReviewScope,
    reason: string,
    source: "guardian" | "review_failure",
    lifecycleSignal: AbortSignal,
  ): BlockResult | undefined {
    if (!subagentSession || !scope.ctx.hasUI || unattendedSession) return undefined;
    // As askUser does: a refusal the model will never see must not count as
    // its revise-first turn, or its retry would go straight to the human.
    const cancelled = cancelledAfterAwait(scope, lifecycleSignal);
    if (cancelled) return cancelled;
    const key = `${scope.gate.label}\0${scope.command}`;
    const refusedIn = reviseFirst.get(key);
    if (refusedIn !== undefined && refusedIn !== turnGeneration) {
      // Escalated now: a later identical attempt is revised first again.
      reviseFirst.delete(key);
      return undefined;
    }
    if (refusedIn === undefined) reviseFirst.set(key, turnGeneration);
    return settle(scope, {
      display: "revise",
      verdict: "revise",
      source,
      reason,
      block: subagentReviseFirstReason(scope.gate.label, reason),
      reviseFirst: true,
    });
  }

  /**
   * Where the guardian could not approve: refuse first, ask a human last.
   * A subagent revises first; `auto` and `afk` block (with `auto` falling
   * back to a live prompt after repeated blocks); `careful`, and an `auto`
   * session with no UI (askUser blocks there itself), ask.
   */
  function needsHuman(
    scope: ReviewScope,
    reason: string,
    source: "guardian" | "review_failure",
    lifecycleSignal: AbortSignal,
  ): Promise<BlockResult | undefined> | BlockResult | undefined {
    const revised = reviseFirstBlock(scope, reason, source, lifecycleSignal);
    if (revised) return revised;
    const mode = approvalModeOf(scope.config);
    // A subagent's revise-first already is its block-first.
    const blockFirst = mode === "afk" || (mode === "auto" && scope.ctx.hasUI && !subagentSession);
    if (!blockFirst) return askUser(scope, reason, lifecycleSignal, source);
    // As askUser does: a block the model will never see must not count.
    const cancelled = cancelledAfterAwait(scope, lifecycleSignal);
    if (cancelled) return cancelled;
    if (mode === "auto") {
      const escalation = blocks.next();
      if (escalation) return askUser(scope, reason, lifecycleSignal, source, escalation);
    }
    const failed = source === "review_failure";
    return settle(scope, {
      display: "blocked",
      verdict: "block",
      source,
      reason,
      block: unattendedSession
        ? unattendedBlockReason(scope.gate.label, reason)
        : mode === "afk"
          ? afkBlockReason(scope.gate.label, reason, failed)
          : autoBlockReason(scope.gate.label, reason, failed),
    });
  }

  /** Apply one settled review. Runs holding the decision slot. */
  function applyReview(
    scope: ReviewScope,
    outcome: Exclude<ReviewAttempt, { kind: "cancelled" }>,
    lifecycleSignal: AbortSignal,
  ): Promise<BlockResult | undefined> | BlockResult | undefined {
    if (outcome.kind === "failed") {
      return needsHuman(scope, `Automatic review failed: ${outcome.reason}`, "review_failure", lifecycleSignal);
    }
    const { verdict } = outcome;
    if (verdict.decision === "approve") {
      blocks.approved();
      revisions.approved();
      const { toolCallId } = scope.target;
      if (verdict.note && toolCallId) approvalNotes.set(toolCallId, verdict.note);
      if (outcome.fastApproval) {
        const { model, pct, ms } = outcome.fastApproval;
        return settle(scope, {
          display: "approved",
          reason: verdict.reason,
          omitDetail: true,
          glyph: "⚡",
          meta: `${model} · ${pct}% · ${ms}ms`,
        });
      }
      return settle(scope, {
        display: "approved",
        reason: verdict.reason,
        ...(verdict.note ? { detail: `note: ${verdict.note}` } : {}),
      });
    }
    if (verdict.decision === "revise") {
      // The agent already had its revision: this one is the user's call.
      if (revisions.repeats(turnGeneration)) {
        return needsHuman(scope, `Revised twice in a row. ${verdict.reason}`, "guardian", lifecycleSignal);
      }
      return settle(scope, {
        display: "revise",
        verdict: "revise",
        source: "guardian",
        reason: verdict.reason,
        block: `Auto Permissions requested revision: ${verdict.reason}\nRevise the command and try again.`,
      });
    }
    return needsHuman(scope, verdict.reason, "guardian", lifecycleSignal);
  }

  /**
   * Wait for a review, then apply it in the decision slot, one command at a
   * time. The slot spans any approval prompt, so a verdict reached while the
   * user was answering another command's prompt is checked against the
   * evidence that answer added, and reviewed again when it changed. The last
   * review `MAX_REVIEWS_PER_COMMAND` allows runs inside the slot.
   */
  async function decide(
    scope: ReviewScope,
    input: Record<string, unknown>,
    lifecycleSignal: AbortSignal,
    firstAttempt: Promise<ReviewAttempt>,
  ): Promise<BlockResult | undefined> {
    const lifecycleStale = () => reviewer.isStale(lifecycleSignal);
    const callSignal = callSignalOf(scope);
    // Same composite the ask path builds, so Esc, a reviewer-lifecycle reset
    // and the end of a codemode script all release a waiting command instead
    // of stranding it behind a prompt it is no longer waiting for.
    const queueSignal = withLifecycle(callSignal, lifecycleSignal);
    let attempt = firstAttempt;
    for (let reviews = 1; ; reviews += 1) {
      const outcome = await attempt;
      if (outcome.kind === "cancelled") return reviewCancelledResult();
      if (decisionQueue.busy) display.show(scope, "queued");
      let releaseDecision: () => void;
      try {
        releaseDecision = await decisionQueue.acquire(queueSignal);
      } catch {
        if (!lifecycleStale()) display.clear(scope);
        return reviewCancelledResult();
      }
      try {
        if (lifecycleStale() || reviewCancelled(callSignal)) {
          if (!lifecycleStale()) display.clear(scope);
          return reviewCancelledResult();
        }
        if (sameKeys(outcome.evidenceKeys, evidenceKeys(scope))) {
          return await applyReview(scope, outcome, lifecycleSignal);
        }
        if (reviews + 1 < MAX_REVIEWS_PER_COMMAND) {
          attempt = runReview(scope, input, lifecycleSignal);
          continue;
        }
        const last = await runReview(scope, input, lifecycleSignal);
        if (last.kind === "cancelled") return reviewCancelledResult();
        return await applyReview(scope, last, lifecycleSignal);
      } finally {
        releaseDecision();
      }
    }
  }

  /**
   * The ruleset's verdict on a shell command, except that one naming the
   * reviewer's own policy or config is always reviewed: no missing rule and
   * no trusted group lets it pass.
   */
  function classifyShell(command: string, config: AutoPermissionsConfig): ReturnType<typeof classifyCommand> {
    const classified = classifyCommand(command, config, trustedGroups);
    return classified.kind === "pass" && commandNamesReviewerFile(command)
      ? { kind: "review", gate: REVIEWER_FILE_GATE }
      : classified;
  }

  /**
   * Start reviews for the guarded bash calls that follow `toolCallId` in the
   * assistant message that issued it. Pi calls tool_call handlers for one
   * message's calls one at a time, so without this their reviews could never
   * overlap. Each result is taken by the call's own handler, and only when the
   * input it finally receives is exactly the input that was reviewed.
   */
  function startSiblingReviews(
    toolCallId: string,
    ctx: ExtensionContext,
    config: AutoPermissionsConfig,
    lifecycleSignal: AbortSignal,
  ): void {
    if (config.reviewConcurrency <= 1) return;
    const index = lastAssistantCalls.findIndex((call) => call.id === toolCallId);
    if (index < 0) return;
    for (const call of lastAssistantCalls.slice(index + 1)) {
      if (!isBashTool(call.name) || siblingReviews.has(call.id)) continue;
      const input = call.arguments as Record<string, unknown> | undefined;
      const command = input?.command;
      if (typeof command !== "string") continue;
      const classified = classifyShell(command, config);
      if (classified.kind !== "review") continue;
      const controller = new AbortController();
      const scope: ReviewScope = {
        ctx,
        config,
        gate: classified.gate,
        command,
        target: { toolName: call.name, toolCallId: call.id },
      };
      siblingReviews.set(call.id, {
        scope,
        input: JSON.stringify(input),
        gateLabel: classified.gate.label,
        attempt: runReview(scope, input!, lifecycleSignal, controller.signal),
        controller,
      });
    }
  }

  /**
   * The early review of this call, when it reviewed exactly this input under
   * this gate. `gateLabel` is undefined when the call no longer needs review
   * (another handler changed it), in which case the early review is dropped.
   */
  function takeSiblingReview(
    toolCallId: string,
    input: unknown,
    gateLabel: string | undefined,
  ): Promise<ReviewAttempt> | undefined {
    const sibling = siblingReviews.get(toolCallId);
    if (!sibling) return undefined;
    siblingReviews.delete(toolCallId);
    if (gateLabel === undefined) {
      sibling.controller.abort();
      display.clear(sibling.scope);
      return undefined;
    }
    if (sibling.input === JSON.stringify(input) && sibling.gateLabel === gateLabel) return sibling.attempt;
    // Changed after it was reviewed early: the fresh review owns the row.
    sibling.controller.abort(SUPERSEDED_REVIEW);
    return undefined;
  }

  /** Drop early reviews whose calls never reached this extension. */
  function abandonSiblingReviews(): void {
    for (const sibling of siblingReviews.values()) {
      sibling.controller.abort();
      display.clear(sibling.scope);
    }
    siblingReviews.clear();
  }

  pi.on("message_end", (event) => {
    const calls = assistantToolCalls((event as { message?: unknown }).message);
    if (calls.length > 0) lastAssistantCalls = calls;
  });

  pi.on("turn_end", () => {
    turnGeneration += 1;
    lastAssistantCalls = [];
    abandonSiblingReviews();
    endScripts();
    scriptRoots.clear();
  });

  pi.on("tool_execution_start", (event) => {
    const { toolCallId, parentToolCallId } = event as { toolCallId?: unknown; parentToolCallId?: unknown };
    if (typeof toolCallId !== "string") return;
    // A provider may reuse a call id in a later turn; that call is live again.
    finishedCalls.delete(toolCallId);
    if (typeof parentToolCallId === "string") {
      scriptRoots.set(toolCallId, scriptRoots.get(parentToolCallId) ?? parentToolCallId);
    }
  });

  pi.on("tool_result", (event) => {
    outputs.remember({
      toolName: event.toolName,
      input: event.input,
      content: event.content,
      nested: event.parentToolCallId !== undefined,
    });
    // An approval's note reaches the agent on the result of the call it was about.
    const note = approvalNotes.get(event.toolCallId);
    if (note === undefined) return;
    approvalNotes.delete(event.toolCallId);
    return {
      content: [...event.content, { type: "text" as const, text: `Auto Permissions note: ${note}` }],
      // Replacing content alone would drop the structured content.
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });

  pi.on("tool_execution_end", (event) => {
    const { toolCallId } = event as { toolCallId?: unknown };
    if (typeof toolCallId !== "string") return;
    // A call that ended without a result (aborted after approval) takes its note with it.
    approvalNotes.delete(toolCallId);
    rememberFinished(toolCallId);
    const controller = scriptsEnded.get(toolCallId);
    if (!controller) return;
    scriptsEnded.delete(toolCallId);
    controller.abort();
  });

  pi.on("tool_call", async (event, ctx) => {
    // Bash is reviewed; so is a file tool changing the reviewer's own policy or config.
    const fileWrite = isBashTool(event.toolName) ? undefined : reviewerFileWrite(event.toolName, event.input, ctx.cwd);
    if (!isBashTool(event.toolName) && fileWrite === undefined) return;
    if (hcLookup) await hcLookup;
    const command = fileWrite?.text ?? (event.input as { command: string }).command;
    const lifecycleSignal = reviewer.lifecycleSignal;

    let config: AutoPermissionsConfig;
    try {
      config = currentConfig(ctx);
    } catch (error) {
      reviewer.discardLineage();
      return { block: true, reason: error instanceof Error ? error.message : String(error) };
    }
    if (!config.enabled) return;
    const parentToolCallId = (event as { parentToolCallId?: string }).parentToolCallId;
    if (!parentToolCallId && fileWrite === undefined) startSiblingReviews(event.toolCallId, ctx, config, lifecycleSignal);
    const scriptToolCallId = parentToolCallId ? scriptRoots.get(parentToolCallId) ?? parentToolCallId : undefined;
    const target: ReviewTarget = {
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      ...(scriptToolCallId ? { scriptToolCallId } : {}),
      ...(fileWrite ? { reviewerFile: fileWrite.file } : {}),
    };
    const input = event.input as Record<string, unknown>;
    const classified: ReturnType<typeof classifyCommand> = fileWrite === undefined
      ? classifyShell(command, config)
      : { kind: "review", gate: REVIEWER_FILE_GATE };
    const early = takeSiblingReview(
      event.toolCallId,
      input,
      classified.kind === "review" ? classified.gate.label : undefined,
    );
    if (classified.kind === "pass") return;
    const gate = classified.gate;
    const scope: ReviewScope = {
      ctx,
      config,
      gate,
      command,
      target,
      ...(parentToolCallId && scriptToolCallId
        ? { callSignal: scriptEndedSignal(parentToolCallId, scriptToolCallId) }
        : {}),
    };
    if (classified.kind === "deny") {
      return settle(scope, {
        verdict: "block",
        source: "deny",
        reason: gate.message ?? gate.label,
        block: denyReason(gate),
      });
    }

    return decide(scope, input, lifecycleSignal, early ?? runReview(scope, input, lifecycleSignal));
  });

  pi.on("before_agent_start", (event, ctx) => {
    // Kept by reference: an extension that runs after this one may still add files.
    instructionFiles = event.systemPromptOptions?.contextFiles ?? instructionFiles;
    let config: AutoPermissionsConfig | undefined;
    try {
      config = loadAutoPermissionsConfig();
      // Another session's menu may have changed the configured mode since this one started.
      showApprovalMode(ctx, approvalModeOf(config));
      if (!config.enabled) return;
    } catch {
      // An invalid config fails closed on the first bash call; the guidance still applies.
    }
    const afk = !unattendedSession && config !== undefined && approvalModeOf(config) === "afk";
    if (!subagentSession && !unattendedSession && !afk) return;
    // On Pi 1.x a returned systemPrompt forces the whole prompt for the run,
    // dropping what later extensions change in its options (pi-agents adds
    // the parent's instruction files there), so the guidance goes into a
    // named section instead. Older Pi takes the prompt as a string.
    // Unattended wins over subagent: its prompts pause no supervising session.
    const [sectionName, guidance] = unattendedSession
      ? [UNATTENDED_PROMPT_SECTION, UNATTENDED_PERMISSIONS_PROMPT]
      : afk
        ? [AFK_PROMPT_SECTION, AFK_PERMISSIONS_PROMPT]
        : [SUBAGENT_PROMPT_SECTION, SUBAGENT_PERMISSIONS_PROMPT];
    const sections = (event as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions?.sections;
    if (sections) {
      sections[sectionName] = guidance;
      return;
    }
    return { systemPrompt: `${event.systemPrompt}\n\n${guidance}` };
  });

  function showApprovalMode(ctx: ExtensionContext, mode: ApprovalMode): void {
    ctx.ui.setStatus("auto-permissions-mode", approvalModeStatus(mode));
  }

  registerSettingsCommand(pi, {
    overrides,
    reviewer,
    approvalMode: {
      set(mode, ctx) {
        if (unattendedSession) return "this session is unattended (PI_AUTO_PERMISSIONS_UNATTENDED=1), which is always afk";
        sessionApprovalMode = mode;
        blocks.reset();
        showApprovalMode(ctx, mode);
        return undefined;
      },
      followConfig(mode, ctx) {
        if (unattendedSession) return;
        sessionApprovalMode = undefined;
        blocks.reset();
        showApprovalMode(ctx, mode);
      },
    },
  });

  function resetCallTracking(): void {
    lastAssistantCalls = [];
    abandonSiblingReviews();
    endScripts();
    finishedCalls.clear();
    scriptRoots.clear();
    outputs.clear();
  }

  pi.on("session_shutdown", async (_event, ctx) => {
    resetCallTracking();
    reviewer.endSession();
    fastReviewer.reset();
    display.shutdown(ctx);
    setHerdrBlocked(pi, false);
  });

  pi.on("session_start", async (_event, ctx) => {
    let config: AutoPermissionsConfig | undefined;
    try {
      config = currentConfig(ctx);
    } catch {
      // Reported by currentConfig; the first bash call fails closed.
    }
    if (config) warnAboutMissingReviewerProvider(ctx, config);

    resetCallTracking();
    // Until the lookup settles the parent is unknown, so no hc message can authorize.
    hcTerminal = hcTerminalFromEnv();
    const lookup: Promise<void> | undefined = hcTerminal
      ? detectHcTerminal().then((found) => {
        if (hcLookup === lookup) hcTerminal = found;
      })
      : undefined;
    hcLookup = lookup;
    subagentSession = detectSubagentContext(ctx.cwd) !== undefined;
    unattendedSession = detectUnattended() !== undefined;
    sessionApprovalMode = undefined;
    blocks.reset();
    revisions.reset();
    approvalNotes.clear();
    if (config) showApprovalMode(ctx, approvalModeOf(config));
    reviseFirst.clear();
    reviewer.startSession(ctx.cwd);
    fastReviewer.reset();
    overrides.restore(ctx.sessionManager.getBranch());
    trustedGroups = ctx.isProjectTrusted() ? loadTrustedGroups(ctx.cwd) : new Set();
  });
}
