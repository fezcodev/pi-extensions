import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { appendJsonlRecord, SIDECAR_ROTATE_BYTES } from "./jsonl-sidecar.js";

/** The two ways a review can end without the command running. */
export type DenialVerdict = "revise" | "block";

/**
 * What produced the denial:
 * - `deny` — a rule blocked mechanically, no reviewer involved
 * - `guardian` — the reviewer's own verdict (a revise, or an ask_user with no
 *   interactive user to ask)
 * - `user` — the user chose Block at the approval prompt
 * - `review_failure` — review infrastructure failed and the command was
 *   blocked rather than waved through
 */
export type DenialSource = "deny" | "guardian" | "user" | "review_failure";

export interface DenialRecord {
  v: 1;
  id: string;
  ts: string;
  sessionId: string;
  cwd: string;
  tool: string;
  gate: { label: string; group: string };
  command: string;
  verdict: DenialVerdict;
  reason: string;
  decisionSource: DenialSource;
  /**
   * A subagent's revise-first refusal: `decisionSource` would have gone to the
   * human (an ask_user verdict or a failed review), and the subagent was told
   * to revise first. Absent on every other denial.
   */
  reviseFirst?: true;
}

/**
 * The user's verdict that a denial should have been an approval: a row of its
 * own in the same ledger, so the log stays append-only. Readers that predate
 * it skip the row, which carries no command.
 */
interface DenialFeedbackRecord {
  v: 1;
  id: string;
  ts: string;
  denialId: string;
  feedback: "wrong";
}

export function buildDenialRecord(input: {
  sessionId: string;
  cwd: string;
  tool: string;
  gate: { label: string; group: string };
  command: string;
  verdict: DenialVerdict;
  reason: string;
  decisionSource: DenialSource;
  reviseFirst?: boolean;
}): DenialRecord {
  return {
    v: 1,
    id: randomUUID(),
    ts: new Date().toISOString(),
    sessionId: input.sessionId,
    cwd: input.cwd,
    tool: input.tool,
    gate: { label: input.gate.label, group: input.gate.group },
    command: input.command,
    verdict: input.verdict,
    reason: input.reason,
    decisionSource: input.decisionSource,
    ...(input.reviseFirst ? { reviseFirst: true as const } : {}),
  };
}

export function appendDenialRecord(path: string, record: DenialRecord): void {
  appendJsonlRecord(path, record, SIDECAR_ROTATE_BYTES);
}

export function appendDenialFeedback(path: string, denialId: string): void {
  const record: DenialFeedbackRecord = { v: 1, id: randomUUID(), ts: new Date().toISOString(), denialId, feedback: "wrong" };
  appendJsonlRecord(path, record, SIDECAR_ROTATE_BYTES);
}

/** A denial as read back, with the user's later feedback on it. */
export interface LoggedDenial extends DenialRecord {
  markedWrong: boolean;
}

/**
 * The newest `limit` denials, newest first, for the `/auto-permissions`
 * Recent denials view. Malformed lines are skipped, a missing file is an
 * empty history, and only the live generation is read — the rotated `.1`
 * file is archival.
 */
export function readRecentDenials(path: string, limit: number): LoggedDenial[] {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const records: DenialRecord[] = [];
  const wrong = new Set<string>();
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as DenialRecord;
      const feedback = value as unknown as Partial<DenialFeedbackRecord> | null;
      if (feedback?.v === 1 && feedback.feedback === "wrong" && typeof feedback.denialId === "string") {
        wrong.add(feedback.denialId);
        continue;
      }
      if (
        value && typeof value === "object" && value.v === 1
        && typeof value.command === "string"
        && typeof value.reason === "string"
        && (value.verdict === "revise" || value.verdict === "block")
        && value.gate && typeof value.gate.label === "string" && typeof value.gate.group === "string"
      ) {
        records.push(value);
      }
    } catch {
      // Skip unparsable lines; the log is append-only best effort.
    }
  }
  return records.slice(-limit).reverse().map((record) => ({ ...record, markedWrong: wrong.has(record.id) }));
}
