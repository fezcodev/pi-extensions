import { isCredentialFile, redactSecrets } from "./redact.js";
import { DEFAULT_EVIDENCE_CAPS, toolBaseName } from "./review.js";

/**
 * Recent tool output, searched for what the command under review names.
 *
 * The evidence stream carries only a short excerpt of each output, and nothing
 * a `read` or a script's inner calls returned. Sending all of it would bloat
 * every later review, so it stays here in full and each review gets just the
 * lines that mention its own targets. In memory only: a resumed session starts
 * empty, which costs context and never authorizes anything.
 */

/** Lines of one earlier output that mention something the proposed command names. */
export interface RelatedOutput {
  from: string;
  lines: string;
}

/** Tools whose output is kept. Others (mail, chat, browser) stay out of the reviewer's reach. */
const REMEMBERED_TOOLS = new Set(["bash", "read", "codemode", "process"]);
/** Of those, the ones whose excerpt the evidence stream already carries. */
const STREAMED_TOOLS = new Set(["bash", "codemode"]);

const MAX_OUTPUTS = 40;
const MAX_OUTPUT_CHARS = 100_000;
const MAX_TOTAL_CHARS = 1_500_000;
const MAX_TERMS = 24;
const MAX_COMMAND_CHARS = 8_000;
const MAX_LINE_CHARS = 300;
const CONTEXT_LINES = 2;
/** A line scoring below this share of the best one is a coincidence, not evidence. */
const MIN_SCORE_SHARE = 0.5;
export const RELATED_OUTPUT_MAX_CHARS = 2_000;

const TOKEN_SEPARATORS = /[\s"'`=;|&(){}<>,$[\]\\]+/u;
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const IGNORED_TERMS = new Set(["dev/null"]);

/** The distinctive names in a command: paths, hosts, services, ids. Flags and plain words, which match anywhere, are not. */
export function commandTerms(command: string): string[] {
  const terms = new Set<string>();
  for (const raw of command.slice(0, MAX_COMMAND_CHARS).split(TOKEN_SEPARATORS)) {
    if (raw.startsWith("-")) continue;
    const token = raw.replace(EDGE_PUNCTUATION, "").toLowerCase();
    for (const term of new Set([token, token.slice(token.lastIndexOf("/") + 1)])) {
      if (term.length >= 5 && /[-_./:\d]/u.test(term) && !IGNORED_TERMS.has(term)) terms.add(term);
      if (terms.size >= MAX_TERMS) return [...terms];
    }
  }
  return [...terms];
}

/** Lines of an output, splitting the `\n` escapes of a script's JSON result and overlong lines too. */
function outputLines(text: string): string[] {
  return text.split(/\r?\n|\\n/u).flatMap((line) => {
    if (line.length <= MAX_LINE_CHARS) return [line];
    return Array.from({ length: Math.ceil(line.length / MAX_LINE_CHARS) }, (_, index) =>
      line.slice(index * MAX_LINE_CHARS, (index + 1) * MAX_LINE_CHARS));
  });
}

interface RememberedOutput {
  from: string;
  lines: string[];
  chars: number;
}

export interface ToolOutput {
  toolName: string;
  input: unknown;
  content: readonly unknown[];
  /** Made from inside another tool, such as a codemode script. */
  nested: boolean;
}

function describeSource(tool: string, input: unknown): string | undefined {
  const args = (input ?? {}) as { command?: unknown; path?: unknown; action?: unknown };
  if (tool === "read") {
    return typeof args.path === "string" && !isCredentialFile(args.path) ? `read ${args.path}` : undefined;
  }
  const detail = tool === "bash" ? args.command : tool === "process" ? args.action : undefined;
  return typeof detail === "string" ? `${tool} ${redactSecrets(detail).slice(0, 160)}` : tool;
}

export class OutputMemory {
  private outputs: RememberedOutput[] = [];

  clear(): void {
    this.outputs = [];
  }

  remember({ toolName, input, content, nested }: ToolOutput): void {
    const tool = toolBaseName(toolName);
    if (!REMEMBERED_TOOLS.has(tool)) return;
    const from = describeSource(tool, input);
    if (from === undefined) return;
    const text = content
      .map((part) => (part as { type?: unknown; text?: unknown } | undefined))
      .flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
      .join("\n");
    // Short enough that the evidence stream already shows all of it.
    if (!nested && STREAMED_TOOLS.has(tool) && text.length <= DEFAULT_EVIDENCE_CAPS.toolOutputMaxChars) return;
    if (!text.trim()) return;
    const kept = redactSecrets(text.slice(0, MAX_OUTPUT_CHARS));
    this.outputs.push({ from, lines: outputLines(kept), chars: kept.length });
    let total = this.outputs.reduce((sum, output) => sum + output.chars, 0);
    while (this.outputs.length > MAX_OUTPUTS || total > MAX_TOTAL_CHARS) total -= this.outputs.shift()!.chars;
  }

  /**
   * The lines that best match the command's own names, with a little context,
   * oldest output first. A name found on few lines counts for more than one
   * found everywhere; between equal lines the newest output wins.
   */
  relatedTo(command: string): RelatedOutput[] {
    const terms = commandTerms(command);
    const frequency = new Map<string, number>();
    const hits: { output: number; line: number; terms: string[] }[] = [];
    let lineCount = 0;
    for (const [output, { lines }] of this.outputs.entries()) {
      lineCount += lines.length;
      for (const [line, text] of lines.entries()) {
        const lower = text.toLowerCase();
        const matched = terms.filter((term) => lower.includes(term));
        if (matched.length === 0) continue;
        hits.push({ output, line, terms: matched });
        for (const term of matched) frequency.set(term, (frequency.get(term) ?? 0) + 1);
      }
    }
    const score = (hit: { terms: string[] }) =>
      hit.terms.reduce((sum, term) => sum + Math.log((lineCount + 1) / frequency.get(term)!), 0);
    const ranked = hits
      .map((hit) => ({ ...hit, score: score(hit) }))
      .sort((a, b) => b.score - a.score || b.output - a.output || a.line - b.line);

    const minScore = (ranked[0]?.score ?? 0) * MIN_SCORE_SHARE;
    const chosen = new Map<number, Set<number>>();
    const seen = new Set<string>();
    let budget = RELATED_OUTPUT_MAX_CHARS;
    for (const hit of ranked) {
      if (hit.score < minScore) break;
      const { lines } = this.outputs[hit.output]!;
      // The same line printed twice is one fact.
      const text = lines[hit.line]!.trim();
      if (seen.has(text)) continue;
      seen.add(text);
      const picked = chosen.get(hit.output) ?? new Set<number>();
      const added: number[] = [];
      for (let line = Math.max(0, hit.line - CONTEXT_LINES); line <= Math.min(lines.length - 1, hit.line + CONTEXT_LINES); line++) {
        if (!picked.has(line)) added.push(line);
      }
      const cost = added.reduce((sum, line) => sum + lines[line]!.length + 1, 0);
      if (cost > budget) break;
      budget -= cost;
      for (const line of added) picked.add(line);
      chosen.set(hit.output, picked);
    }
    return [...chosen.entries()].sort(([a], [b]) => a - b).map(([output, picked]) => {
      const { from, lines } = this.outputs[output]!;
      const order = [...picked].sort((a, b) => a - b);
      return {
        from,
        lines: order.map((line, index) => `${index > 0 && order[index - 1] !== line - 1 ? "…\n" : ""}${lines[line]}`).join("\n"),
      };
    });
  }
}
