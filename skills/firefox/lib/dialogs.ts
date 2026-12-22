import type { Browser, Frame, Page } from "puppeteer-core";
import { withTimeout } from "./browser-runtime.ts";
import { FirefoxError } from "./ipc.ts";
import { bidiConnection, frameId, onUserPrompt, type UserPrompt } from "./isolated-page.ts";
import { watchFrames, watchPages } from "./page-events.ts";
import type { DialogInfo } from "./protocol.ts";
import { truncate } from "./redaction.ts";

function describe({ info: { type, message, defaultValue } }: UserPrompt): DialogInfo {
	return {
		type,
		message: truncate(message),
		defaultValue: defaultValue === undefined ? undefined : truncate(defaultValue),
	};
}

/**
 * If the user or a command decides to stay on the page, Firefox reports a failed navigation without a URL (Mozilla bug
 * 1908952). Puppeteer then loses the URL of the frame, which this restores.
 */
function keepUrl(frame: Frame, prompt: UserPrompt) {
	const url = frame.url();
	prompt.once("closed", () => {
		if (frame.url() !== undefined) return;
		bidiConnection(frame.page().browser()).emit("browsingContext.historyUpdated", {
			context: frameId(frame),
			timestamp: Date.now(),
			url,
		});
	});
}

/** Tracks the open dialogs of all tabs. A page runs no scripts and handles no input while it shows a dialog. */
export class Dialogs {
	/** Oldest first. Firefox shows and answers the dialogs of a tab in this order. */
	#open: { page: Page; prompt: UserPrompt }[] = [];
	/** Operations that a dialog stopped. They continue when the dialog closes. */
	#interrupted = new WeakMap<Page, Promise<unknown>>();

	static async attach(browser: Browser) {
		const dialogs = new Dialogs();
		await watchPages(browser, (page) => watchFrames(page, (frame) => onUserPrompt(frame, (prompt) => {
			const entry = { page, prompt };
			dialogs.#open.push(entry);
			if (prompt.info.type === "beforeunload") keepUrl(frame, prompt);
			prompt.once("closed", () => {
				dialogs.#open = dialogs.#open.filter((candidate) => candidate !== entry);
			});
		})));
		return dialogs;
	}

	#current(page: Page) {
		return this.#open.find((entry) => entry.page === page)?.prompt;
	}

	list() {
		return this.#open.map(({ page, prompt }) => ({ page, dialog: describe(prompt) }));
	}

	requireNone(page: Page) {
		const prompt = this.#current(page);
		if (!prompt) return;
		const { type, message } = describe(prompt);
		throw new FirefoxError(
			`The page shows a dialog (${type}): ${message}\n`
			+ "Run `firefox dialog accept` or `firefox dialog dismiss` first.",
		);
	}

	/** Returns the dialog that the page shows when the operation ends or a dialog opens. */
	async #dialogDuring(page: Page, operation: Promise<unknown>) {
		const { promise: opened, resolve: onDialog } = Promise.withResolvers<unknown>();
		page.once("dialog", onDialog);
		try {
			await Promise.race([operation, opened]);
		} finally {
			page.off("dialog", onDialog);
		}
		const prompt = this.#current(page);
		return prompt && describe(prompt);
	}

	/** Waits for the operation, but not longer than until the page opens a dialog. */
	async runUntilDialog(page: Page, operation: Promise<unknown>) {
		const dialog = await this.#dialogDuring(page, operation);
		if (dialog) this.#interrupted.set(page, operation.catch((error) => console.error(error)));
		return dialog;
	}

	/** For operations that Firefox does not finish while the page shows a dialog. Fails if a dialog opens. */
	async runWithoutDialog<T>(page: Page, operation: () => Promise<T>) {
		this.requireNone(page);
		const running = operation();
		if (await this.runUntilDialog(page, running)) this.requireNone(page);
		return running;
	}

	/** Returns the next dialog if the interrupted operation opens one. */
	async answer(page: Page, { accept, text }: { accept: boolean; text?: string }) {
		const prompt = this.#current(page);
		if (!prompt) {
			throw new FirefoxError("The tab shows no dialog. Run `firefox dialog` to list the open dialogs of all tabs.");
		}
		const { type, defaultValue } = prompt.info;
		if (text !== undefined && type !== "prompt") {
			throw new FirefoxError(`This dialog takes no text, because its type is ${type}.`);
		}
		try {
			// Without a text, Firefox would replace the default value with an empty text.
			await prompt.handle({ accept, userText: text ?? defaultValue });
		} catch (error) {
			if (prompt.closed) throw new FirefoxError("The dialog closed before Firefox received the answer.", { cause: error });
			throw error;
		}
		// The next command must not start while the interrupted operation still sends input.
		const settled = withTimeout(this.#interrupted.get(page) ?? Promise.resolve(), 5_000, "The interrupted command")
			.catch((error) => console.error(error));
		return this.#dialogDuring(page, settled);
	}
}
