import { randomUUID } from "node:crypto";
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

export function appendFastShadowRecord(path: string, record: FastShadowRecord): void {
  appendJsonlRecord(path, record, SIDECAR_ROTATE_BYTES);
}
