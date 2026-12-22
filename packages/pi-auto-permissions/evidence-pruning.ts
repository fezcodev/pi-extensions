import { TOOL_OUTPUT_MARKER, truncateEvidenceText, type ReviewEvidenceRecord } from "./review.js";

/**
 * Keeping a long session's reviewer conversation small. The conversation is
 * append-only so the provider's prompt cache holds, which means history can
 * only be shortened by rebuilding it. Both reviewers share this policy: extend
 * until the prompt passes the lineage's `pruneAt`, then rebuild once with the
 * older tool and script records shortened.
 */

/** Rebuild once a review's prompt passes this many tokens. */
export const PRUNE_PROMPT_TOKENS = 120_000;
/** A rebuilt conversation grows by this factor before the next rebuild, so one that cannot shrink is not rebuilt on every review. */
const PRUNE_REGROWTH = 1.5;

/** Tool calls kept in full on a rebuild. */
export const FULL_REBUILD_KEEP_TOOL_RECORDS = 20;
/** Scripts kept in full on a rebuild; a session can run many. */
export const FULL_REBUILD_KEEP_SCRIPT_RECORDS = 5;
/** What an older tool call keeps: enough of the command to show what the session did and created. */
const COLLAPSED_TOOL_MAX_CHARS = 240;

/** The prompt size at which a conversation just rebuilt at `promptTokens` is rebuilt again. */
export function nextPruneAt(promptTokens: number): number {
  return Math.max(PRUNE_PROMPT_TOKENS, Math.ceil(promptTokens * PRUNE_REGROWTH));
}

const TOOL_PATTERN = /^TOOL \S+/;
const SCRIPT_PATTERN = /^SCRIPT (\S+ \[[^\]]*\])/;

/** All but the newest `keep` of these indexes; `keep` 0 keeps every one. */
function olderThanNewest(indexes: readonly number[], keep: number): Set<number> {
  return new Set(keep > 0 ? indexes.slice(0, Math.max(0, indexes.length - keep)) : []);
}

/**
 * Shorten all but the newest tool calls to the command and whether it
 * succeeded, and all but the newest scripts to their id. User records and
 * CUSTOM injected records are left verbatim: they carry authorization and
 * motive. Keys are preserved so later deltas still prefix-match. Apply only
 * when building a full envelope; mid-lineage the evidence must stay append-only.
 */
export function applyFullRebuildEviction(
  records: readonly ReviewEvidenceRecord[],
  keepLastToolRecords: number = FULL_REBUILD_KEEP_TOOL_RECORDS,
  keepLastScriptRecords: number = FULL_REBUILD_KEEP_SCRIPT_RECORDS,
): ReviewEvidenceRecord[] {
  const indexesOf = (source: ReviewEvidenceRecord["source"], pattern: RegExp) =>
    records.flatMap((record, index) => (record.source === source && pattern.test(record.text) ? [index] : []));
  const olderTools = olderThanNewest(indexesOf("tool", TOOL_PATTERN), keepLastToolRecords);
  const olderScripts = olderThanNewest(indexesOf("assistant", SCRIPT_PATTERN), keepLastScriptRecords);
  return records.map((record, index) => {
    if (olderScripts.has(index)) {
      return { ...record, text: `SCRIPT ${SCRIPT_PATTERN.exec(record.text)![1]} (source elided)` };
    }
    if (!olderTools.has(index)) return record;
    return { ...record, text: truncateEvidenceText(record.text.split(TOOL_OUTPUT_MARKER)[0]!, COLLAPSED_TOOL_MAX_CHARS) };
  });
}
