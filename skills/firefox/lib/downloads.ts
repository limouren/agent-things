import { EventEmitter, once } from "node:events";
import type { Browser, Page } from "puppeteer-core";
import { EventBuffer } from "./event-buffer.ts";
import { FirefoxError } from "./ipc.ts";
import { bidiConnection, frameId } from "./isolated-page.ts";
import type { DownloadInfo, EventList } from "./protocol.ts";
import { cleanUrl } from "./redaction.ts";

const MAX_DOWNLOADS = 500;

interface DownloadEvent {
	/** Missing in Firefox versions that cannot tell which download ended. */
	download?: string;
	context: string;
	navigation: string | null;
	timestamp: number;
	url: string;
}

interface DownloadRecord {
	key: string;
	context: string;
	/** Set if a wait command already reported the end. */
	reported: boolean;
	info: DownloadInfo;
}

function hasEnded({ info }: DownloadRecord) {
	return info.state !== "in-progress";
}

function hasErrorCode(error: unknown, code: string) {
	return error instanceof Error && error.message.includes(`: ${code}`);
}

/** Records the downloads of all tabs. Never deletes a file. */
export class Downloads {
	#browser: Browser;
	#records = new EventBuffer<DownloadRecord>(MAX_DOWNLOADS);
	#changes = new EventEmitter().setMaxListeners(0);
	#count = 0;
	#isSupported = true;

	private constructor(browser: Browser) {
		this.#browser = browser;
	}

	/** Without a directory, Firefox uses the download settings of the profile. */
	static async attach(browser: Browser, directory?: string) {
		const downloads = new Downloads(browser);
		const connection = bidiConnection(browser);
		connection.on<DownloadEvent & { suggestedFilename: string }>(
			"browsingContext.downloadWillBegin",
			(event) => downloads.#onBegin(event),
		);
		connection.on<DownloadEvent & { status: "complete" | "canceled"; filepath?: string | null }>(
			"browsingContext.downloadEnd",
			(event) => downloads.#onEnd(event),
		);
		try {
			// Puppeteer subscribes to all events that this Firefox has. This request fails if these are missing.
			await connection.send("session.subscribe", {
				events: ["browsingContext.downloadWillBegin", "browsingContext.downloadEnd"],
			});
		} catch (error) {
			if (!hasErrorCode(error, "invalid argument")) throw error;
			downloads.#isSupported = false;
		}
		if (directory !== undefined) await downloads.#saveTo(directory);
		return downloads;
	}

	async #saveTo(destinationFolder: string) {
		try {
			await bidiConnection(this.#browser).send("browser.setDownloadBehavior", {
				downloadBehavior: { type: "allowed", destinationFolder },
			});
		} catch (error) {
			if (!hasErrorCode(error, "unknown command")) throw error;
			throw new FirefoxError(
				"This Firefox version does not support --download-dir. Update Firefox, or start without this option.",
				{ cause: error },
			);
		}
	}

	#onBegin(event: DownloadEvent & { suggestedFilename: string }) {
		const { download, context, timestamp, url, suggestedFilename } = event;
		if (download === undefined) {
			this.#isSupported = false;
		} else {
			this.#records.add({
				key: download,
				context,
				reported: false,
				info: {
					id: `d${this.#count += 1}`,
					time: new Date(timestamp).toISOString(),
					filename: suggestedFilename,
					url: cleanUrl(url),
					state: "in-progress",
				},
			});
		}
		this.#changes.emit("change");
		void this.#endNavigation(event);
	}

	#onEnd({ download, status, filepath }: DownloadEvent & { status: "complete" | "canceled"; filepath?: string | null }) {
		const record = this.#records.find(({ key }) => key === download);
		if (!record) return;
		record.info.state = status === "complete" ? "complete" : "failed";
		record.info.path = filepath ?? undefined;
		this.#changes.emit("change");
	}

	/**
	 * A download ends the navigation that started it, but Firefox does not report that. Puppeteer would wait for the
	 * end of this navigation, and all later navigations of the tab would run into a timeout.
	 */
	async #endNavigation({ context, navigation, timestamp }: DownloadEvent) {
		if (navigation === null) return;
		const frames = (await this.#browser.pages()).flatMap((page) => page.frames());
		const frame = frames.find((candidate) => frameId(candidate) === context);
		if (!frame) return;
		bidiConnection(this.#browser).emit("browsingContext.navigationAborted", {
			context,
			navigation,
			timestamp,
			url: frame.url(),
		});
	}

	#requireSupport() {
		if (!this.#isSupported) {
			throw new FirefoxError("This Firefox version does not report downloads completely. Update Firefox.");
		}
	}

	/** Returns the ID of the newest download that the main frame of the tab started. */
	latestIn(page: Page) {
		const context = frameId(page.mainFrame());
		return this.#records.list((record) => record.context === context, 1).entries[0]?.info.id;
	}

	onChange(listener: () => void) {
		this.#changes.on("change", listener);
	}

	hasInProgress() {
		return this.#records.find((record) => !hasEnded(record)) !== undefined;
	}

	list(limit: number): EventList<DownloadInfo> {
		this.#requireSupport();
		const { entries, ...counts } = this.#records.list(() => true, limit);
		return { entries: entries.map(({ info }) => info), ...counts };
	}

	/** Downloads in progress stay, so that their end can be reported. */
	clear() {
		this.#requireSupport();
		this.#records.clear(hasEnded);
	}

	/** Waits for at least one download that no earlier call reported, and until all of these ended. */
	async wait({ timeoutMs, signal }: { timeoutMs: number; signal: AbortSignal }) {
		const timeout = AbortSignal.timeout(timeoutMs);
		while (true) {
			this.#requireSupport();
			signal.throwIfAborted();
			const { entries: records } = this.#records.list(({ reported }) => !reported, MAX_DOWNLOADS);
			if (records.length > 0 && records.every(hasEnded)) {
				for (const record of records) record.reported = true;
				return records.map(({ info }) => info);
			}
			try {
				await once(this.#changes, "change", { signal: AbortSignal.any([signal, timeout]) });
			} catch (error) {
				if (!timeout.aborted) throw error;
				const active = records.filter((record) => !hasEnded(record)).map(({ info }) => `${info.id} ${info.filename}`);
				throw new FirefoxError(
					`Waited ${timeoutMs} ms for ${active.length > 0 ? `the end of ${active.join(", ")}` : "a download to start"}.`,
				);
			}
		}
	}
}
