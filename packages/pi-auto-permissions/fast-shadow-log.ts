import { randomUUID } from "node:crypto";
import type { FastReviewerConfig } from "./config.js";
import { FAST_FLAG_NAMES, type FastFlagName, type FastReviewResult } from "./fast-reviewer.js";
import { appendJsonlRecord, SIDECAR_ROTATE_BYTES } from "./jsonl-sidecar.js";

export type ShadowGuardianDecision = "approve" | "revise" | "ask_user" | "failed";

export interface FastShadowRecord {
  v: 1;
  id: string;
  ts: string;
  sessionId: string;
  cwd: string;
  tool: string;
  gate: { label: string; group: string };
  command: string;
  fast: {
    provider: string;
    model: string;
    wouldApprove: boolean;
    ms: number;
    pApprove?: number;
    flags?: Record<string, number>;
    error?: string;
  };
  guardian: {
    decision: ShadowGuardianDecision;
    reason: string;
  };
  /** True when the fast reviewer would have approved a command the guardian did not approve. */
  falseApprove: boolean;
}

export function buildFastShadowRecord(input: {
  sessionId: string;
  cwd: string;
  tool: string;
  gate: { label: string; group: string };
  command: string;
  fast: FastShadowRecord["fast"];
  guardian: FastShadowRecord["guardian"];
}): FastShadowRecord {
  return {
    v: 1,
    id: randomUUID(),
    ts: new Date().toISOString(),
    sessionId: input.sessionId,
    cwd: input.cwd,
    tool: input.tool,
    gate: { label: input.gate.label, group: input.gate.group },
    command: input.command,
    fast: {
      provider: input.fast.provider,
      model: input.fast.model,
      wouldApprove: input.fast.wouldApprove,
      ms: input.fast.ms,
      ...(input.fast.pApprove !== undefined ? { pApprove: input.fast.pApprove } : {}),
      ...(input.fast.flags !== undefined ? { flags: input.fast.flags } : {}),
      ...(input.fast.error !== undefined ? { error: input.fast.error } : {}),
    },
    guardian: {
      decision: input.guardian.decision,
      reason: input.guardian.reason,
    },
    falseApprove: input.fast.wouldApprove && input.guardian.decision !== "approve",
  };
}

/**
 * What kept a command from being fast-approved: safety questions over `maxFlag`, `verdict` under
 * `minApprove`, `error` for no usable answer, `rule` when the fast reviewer was never asked.
 */
export type FastStop = FastFlagName | "verdict" | "error" | "rule";

/**
 * One review in active mode. Without the command, its folder or the guardian's reason, which can
 * quote it: `sessionId` and `toolCallId` lead to the call in the session file.
 */
export interface FastActiveRecord {
  v: 1;
  id: string;
  ts: string;
  mode: "active";
  sessionId: string;
  toolCallId?: string;
  gate: { label: string; group: string };
  /** Empty exactly when the fast reviewer approved. */
  stoppedBy: FastStop[];
  /** Absent when the fast reviewer was never asked. */
  fast?: { model: string; ms: number; pApprove?: number; flags?: Record<FastFlagName, number>; error?: string };
  /** The full reviewer's decision; absent when the fast reviewer approved. */
  guardian?: { decision: ShadowGuardianDecision; ms: number };
}

export function buildFastActiveRecord(input: {
  sessionId: string;
  toolCallId?: string;
  gate: { label: string; group: string };
  config: Pick<FastReviewerConfig, "model" | "minApprove" | "maxFlag">;
  fast?: Exclude<FastReviewResult, { kind: "cancelled" }>;
  guardian?: FastActiveRecord["guardian"];
}): FastActiveRecord {
  const { config, fast } = input;
  let stoppedBy: FastStop[] = [];
  if (!fast) stoppedBy = ["rule"];
  else if (fast.pApprove === undefined || fast.flags === undefined) stoppedBy = ["error"];
  else if (fast.kind === "escalate") {
    const { flags, pApprove } = fast;
    stoppedBy = FAST_FLAG_NAMES.filter((name) => flags[name] > config.maxFlag);
    if (pApprove < config.minApprove) stoppedBy.push("verdict");
  }
  return {
    v: 1,
    id: randomUUID(),
    ts: new Date().toISOString(),
    mode: "active",
    sessionId: input.sessionId,
    ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
    gate: { label: input.gate.label, group: input.gate.group },
    stoppedBy,
    ...(fast
      ? {
        fast: {
          model: config.model,
          ms: fast.ms,
          ...(fast.pApprove !== undefined ? { pApprove: fast.pApprove } : {}),
          ...(fast.flags !== undefined ? { flags: fast.flags } : {}),
          ...(stoppedBy[0] === "error" ? { error: fast.reason } : {}),
        },
      }
      : {}),
    ...(input.guardian ? { guardian: input.guardian } : {}),
  };
}

export function appendFastShadowRecord(path: string, record: FastShadowRecord | FastActiveRecord): void {
  appendJsonlRecord(path, record, SIDECAR_ROTATE_BYTES);
}
