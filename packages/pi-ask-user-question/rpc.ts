/**
 * The questionnaire for RPC clients (T3 Code, editors), which cannot render
 * `ctx.ui.custom()`: one plain `select` or `input` dialog after another, with
 * the same result as the terminal dialog.
 *
 * Titles, "N. label — description" lines and the free-text follow-up are worded
 * as @juicesharp/rpiv-ask-user-question words them, because clients recognise
 * that form: T3 Code lays a single-select question out from it, and answers the
 * follow-up itself with what the user typed. Any other client shows plain text.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { QuestionnaireSession } from "./questionnaire.ts";
import { type AskUserParams, CUSTOM_ANSWER_LABEL, type QuestionnaireResult } from "./tool/schema.ts";

type Question = AskUserParams["questions"][number];
type DialogUI = Pick<ExtensionContext["ui"], "select" | "input">;

/** A client that answers by itself could toggle one checkbox forever. */
const MAX_DIALOGS_PER_QUESTION = 50;

const optionLine = (option: Question["options"][number], index: number): string =>
	`${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`;

const heading = (question: Question): string => `[${question.header}] ${question.question}`;

/** A dialog has no preview pane, so previews follow the question. */
function previews(question: Question): string {
	return question.options
		.map((option, i) => (option.preview ? `\n\n--- ${i + 1}. ${option.label} preview ---\n${option.preview}` : ""))
		.join("");
}

/** The options a typed "1, 3" (or their labels) names, or undefined when any part names none. Row numbers win: the title asks for them. */
function namedOptions(text: string, labels: string[]): string[] | undefined {
	const named = text.split(",").map((part) => {
		const token = part.trim();
		return (/^\d+\.?$/.test(token) ? labels[Number.parseInt(token, 10) - 1] : undefined) ?? labels.find((label) => label === token);
	});
	return named.every((label) => label !== undefined) ? named : undefined;
}

export class RpcQuestionnaire {
	private readonly closed = new AbortController();
	private outcome: QuestionnaireResult | undefined;

	constructor(
		private readonly session: QuestionnaireSession,
		private readonly params: AskUserParams,
		private readonly ui: DialogUI,
	) {}

	/** Ends the questionnaire with a result from elsewhere (a remote answer). */
	settle(result: QuestionnaireResult): void {
		if (this.outcome) return;
		this.outcome = result;
		this.closed.abort();
	}

	/** Declines, keeping the answers already given. */
	cancel(): void {
		this.settle(this.session.cancelledResult());
	}

	async run(): Promise<QuestionnaireResult> {
		for (const [index, question] of this.params.questions.entries()) {
			if (this.outcome) break;
			this.session.goTo(index);
			const answered = question.multiSelect ? await this.askMany(question) : await this.askOne(question);
			if (!answered) this.cancel();
		}
		return this.outcome ?? this.session.result();
	}

	/** The reply, or undefined when the dialog was dismissed, answered with nothing, or closed by `settle`. */
	private async reply(dialog: Promise<string | undefined>): Promise<string | undefined> {
		const value: unknown = await dialog;
		return this.outcome || typeof value !== "string" || !value.trim() ? undefined : value;
	}

	private select(title: string, rows: string[]): Promise<string | undefined> {
		return this.reply(this.ui.select(title, rows, { signal: this.closed.signal }));
	}

	private async typeAnswer(question: Question): Promise<string | undefined> {
		const options = question.options.map(optionLine).join("\n");
		const title = `${heading(question)}\n\n${options}\n\nType your answer:`;
		return (await this.reply(this.ui.input(title, "", { signal: this.closed.signal })))?.trim();
	}

	/** False when the user dismissed the question. */
	private async askOne(question: Question): Promise<boolean> {
		const lines = question.options.map(optionLine);
		const typeRow = `${lines.length + 1}. ${CUSTOM_ANSWER_LABEL}`;
		for (let dialogs = 0; dialogs < MAX_DIALOGS_PER_QUESTION; dialogs++) {
			const reply = await this.select(`${heading(question)}${previews(question)}`, [...lines, typeRow]);
			if (reply === undefined) return false;
			if (reply === typeRow) {
				const text = await this.typeAnswer(question);
				if (this.outcome) return false;
				if (text === undefined) continue; // back to the options, like Esc in the text field
				this.session.recordAnswer(text, { custom: true });
				return true;
			}
			// Some clients let the user type instead of picking, and return that text.
			const typed = reply.trim();
			const picked = question.options[lines.indexOf(reply)] ?? question.options.find((option) => option.label === typed);
			if (picked) this.session.recordAnswer(picked.label);
			else this.session.recordAnswer(typed, { custom: true });
			return true;
		}
		return false;
	}

	/** Checkboxes as a menu that comes back after each toggle, until "Done". */
	private async askMany(question: Question): Promise<boolean> {
		const labels = question.options.map((option) => option.label);
		const checked = new Set<string>();
		const record = (text?: string) => {
			const picked = labels.filter((label) => checked.has(label));
			this.session.recordMultiAnswer(text ? [...picked, text] : picked, { custom: text !== undefined });
			return true;
		};
		const title = `${heading(question)}${previews(question)}\n\nPick each one that applies, then Done. If you can type here, "1, 3" or your own words answer it at once.`;
		const typeRow = `${labels.length + 1}. ${CUSTOM_ANSWER_LABEL}`;
		for (let dialogs = 0; dialogs < MAX_DIALOGS_PER_QUESTION; dialogs++) {
			const rows = question.options.map((option, i) => `[${checked.has(option.label) ? "x" : " "}] ${optionLine(option, i)}`);
			const doneRow = `Done (${checked.size === 0 ? "none of these" : `${checked.size} checked`})`;
			const reply = await this.select(title, [...rows, typeRow, doneRow]);
			if (reply === undefined) return false;
			if (reply === doneRow) return record();
			if (reply === typeRow) {
				const text = await this.typeAnswer(question);
				if (this.outcome) return false;
				if (text !== undefined) return record(text);
				continue;
			}
			const toggled = labels[rows.indexOf(reply)];
			if (toggled !== undefined) {
				if (!checked.delete(toggled)) checked.add(toggled);
				continue;
			}
			const typed = reply.trim();
			const named = namedOptions(typed, labels);
			if (!named) return record(typed);
			for (const label of named) checked.add(label);
			return record();
		}
		return false;
	}
}
