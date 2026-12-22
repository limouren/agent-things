import type { Browser, Frame, HTTPRequest, HTTPResponse, Page } from "puppeteer-core";
import { FirefoxError } from "./ipc.ts";
import { type LogEntry, type LogValue, onLogEntry } from "./isolated-page.ts";
import type {
	BrowsingMethods,
	ConsoleEntry,
	ConsoleLevel,
	EventList,
	NetworkRequest,
	NetworkRequestDetails,
	NetworkTimings,
} from "./protocol.ts";
import { isSecretProperty, REDACTED, redactUrl, redactUrls } from "./redaction.ts";

const MAX_CONSOLE_ENTRIES = 500;
const MAX_REQUESTS = 1_000;
const MAX_TEXT_LENGTH = 2_000;
const MAX_FUNCTION_NAME_LENGTH = 100;
const MAX_STACK_FRAMES = 5;
const MAX_VALUE_DEPTH = 4;

const LEVELS: ConsoleLevel[] = ["debug", "info", "warn", "error"];

/** Other headers can contain credentials or personal data. */
const RECORDED_HEADERS = [
	"access-control-allow-origin",
	"allow",
	"cache-control",
	"content-length",
	"content-type",
	"location",
	"retry-after",
];

/** Keeps the newest events. */
class EventBuffer<T> {
	#events: T[] = [];
	#discarded = 0;
	#capacity: number;

	constructor(capacity: number) {
		this.#capacity = capacity;
	}

	add(event: T) {
		this.#events.push(event);
		if (this.#events.length > this.#capacity) {
			this.#events.shift();
			this.#discarded += 1;
		}
	}

	find(matches: (event: T) => boolean) {
		return this.#events.find(matches);
	}

	list(matches: (event: T) => boolean, limit: number): EventList<T> {
		const found = this.#events.filter(matches);
		return {
			entries: found.slice(-limit),
			omitted: Math.max(0, found.length - limit),
			discarded: this.#discarded,
		};
	}

	clear() {
		this.#events = [];
		this.#discarded = 0;
	}
}

interface TabEvents {
	console: EventBuffer<ConsoleEntry>;
	network: EventBuffer<NetworkRequestDetails>;
}

function truncate(text: string, maxLength = MAX_TEXT_LENGTH) {
	return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function cleanText(text: string, maxLength?: number) {
	return truncate(redactUrls(text), maxLength);
}

function cleanUrl(url: string) {
	return truncate(redactUrl(url));
}

function plainValue({ type, value }: LogValue, depth = 0): unknown {
	if (type === "null") return null;
	if (Array.isArray(value)) {
		if (depth === MAX_VALUE_DEPTH) return "…";
		// Other types are lists, for example a NodeList.
		if (type !== "object" && type !== "map") return value.map((item) => plainValue(item, depth + 1));
		return Object.fromEntries(value.map(([key, item]) => {
			const name = typeof key === "string" ? key : JSON.stringify(plainValue(key, depth + 1));
			return [name, isSecretProperty(name) ? REDACTED : plainValue(item, depth + 1)];
		}));
	}
	return value === undefined || typeof value === "object" ? `[${type}]` : value;
}

/** Firefox shows an object only as, for example, "Object(2)". Its arguments contain the properties. */
function consoleText({ text, args = [] }: LogEntry) {
	const objects = args.filter(({ type, value }) =>
		["object", "array", "map", "set"].includes(type) && Array.isArray(value));
	const placeholder = /\b(?:Object|Array|Map|Set)\(\d+\)/g;
	// With a different count, the page wrote such a text itself, so the order is not reliable.
	if (text?.match(placeholder)?.length !== objects.length) return text;
	return text.replace(placeholder, () => JSON.stringify(plainValue(objects.shift()!)));
}

function consoleEntry(entry: LogEntry): ConsoleEntry {
	const callFrames = entry.stackTrace?.callFrames ?? [];
	return {
		time: new Date(entry.timestamp).toISOString(),
		level: entry.level,
		type: entry.type === "javascript" ? "exception" : "console",
		text: cleanText(consoleText(entry) || `(${entry.method ?? "error"} without a message)`),
		stack: callFrames.slice(0, MAX_STACK_FRAMES).map(({ functionName, url, lineNumber, columnNumber }) => {
			// Firefox counts from 0, but editors count from 1.
			const location = `${cleanUrl(url)}:${lineNumber + 1}:${columnNumber + 1}`;
			return functionName ? `${cleanText(functionName, MAX_FUNCTION_NAME_LENGTH)} (${location})` : location;
		}),
	};
}

function recordedHeaders(response: HTTPResponse) {
	const headers = response.headers();
	return Object.fromEntries(
		RECORDED_HEADERS.filter((name) => name in headers).map((name) => [name, cleanUrl(headers[name])]),
	);
}

function networkTimings(response: HTTPResponse): NetworkTimings {
	const timing = response.timing()!;
	// Firefox uses 0 for a phase that did not occur, for example on a reused connection.
	const phase = (start: number, end: number) => start > 0 && end >= start ? Math.round(end - start) : undefined;
	return {
		dnsMs: phase(timing.dnsStart, timing.dnsEnd),
		connectMs: phase(timing.connectStart, timing.connectEnd),
		waitMs: phase(timing.sendStart, timing.receiveHeadersStart),
		downloadMs: phase(timing.receiveHeadersStart, timing.receiveHeadersEnd),
	};
}

/** Records console messages, page errors and requests of all tabs, without secrets that it can recognize. */
export class Diagnostics {
	#browser: Browser;
	#tabs = new Map<Page, TabEvents>();
	#requestCount = 0;

	private constructor(browser: Browser) {
		this.#browser = browser;
	}

	static async attach(browser: Browser) {
		const diagnostics = new Diagnostics(browser);
		// Puppeteer handles the next event of Firefox only after these listeners are set.
		browser.on("targetcreated", () => diagnostics.#watchNewPages());
		await diagnostics.#watchNewPages();
		return diagnostics;
	}

	/** Targets are not useful here, because the target of a frame creates a second page object for its events. */
	async #watchNewPages() {
		for (const page of await this.#browser.pages()) {
			if (!this.#tabs.has(page)) this.#watch(page);
		}
	}

	#watch(page: Page) {
		const events: TabEvents = {
			console: new EventBuffer(MAX_CONSOLE_ENTRIES),
			network: new EventBuffer(MAX_REQUESTS),
		};
		this.#tabs.set(page, events);
		page.once("close", () => this.#tabs.delete(page));

		const watchConsole = (frame: Frame) => onLogEntry(frame, (entry) => events.console.add(consoleEntry(entry)));
		page.frames().forEach(watchConsole);
		page.on("frameattached", watchConsole);
		this.#watchNetwork(page, events.network);
	}

	#watchNetwork(page: Page, buffer: TabEvents["network"]) {
		const records = new WeakMap<HTTPRequest, NetworkRequestDetails>();
		page.on("request", (request) => {
			const record: NetworkRequestDetails = {
				id: `r${this.#requestCount += 1}`,
				time: new Date().toISOString(),
				method: request.method(),
				url: cleanUrl(request.url()),
				state: "pending",
			};
			records.set(request, record);
			buffer.add(record);
		});
		page.on("response", (response) => {
			const record = records.get(response.request());
			if (record) record.status = response.status();
		});
		const complete = (request: HTTPRequest) => {
			const record = records.get(request);
			if (!record) return;
			const failure = request.failure();
			const response = request.response();
			const previous = request.redirectChain().at(-1);
			Object.assign(record, {
				state: failure ? "failed" : "finished",
				failure: failure ? cleanText(failure.errorText) : undefined,
				durationMs: Date.now() - Date.parse(record.time),
				redirectedFrom: previous && records.get(previous)?.id,
				...(response && {
					status: response.status(),
					fromCache: response.fromCache(),
					headers: recordedHeaders(response),
					timings: networkTimings(response),
				}),
			} satisfies Partial<NetworkRequestDetails>);
		};
		page.on("requestfinished", complete);
		page.on("requestfailed", complete);
	}

	#eventsOf(page: Page) {
		const events = this.#tabs.get(page);
		if (!events) throw new FirefoxError("The tab closed.");
		return events;
	}

	listConsole(page: Page, { level = "debug", limit }: BrowsingMethods["listConsole"]["params"]) {
		const minimum = LEVELS.indexOf(level);
		return this.#eventsOf(page).console.list((entry) => LEVELS.indexOf(entry.level) >= minimum, limit);
	}

	clearConsole(page: Page) {
		this.#eventsOf(page).console.clear();
	}

	listNetwork(
		page: Page,
		{ failed, status, method, url, limit }: BrowsingMethods["listNetwork"]["params"],
	): EventList<NetworkRequest> {
		const statusStart = status?.replace(/x+$/i, "");
		const { entries, ...counts } = this.#eventsOf(page).network.list((request) =>
			(!failed || request.state === "failed")
			&& (statusStart === undefined || String(request.status ?? "").startsWith(statusStart))
			&& (method === undefined || request.method.toUpperCase() === method.toUpperCase())
			&& (url === undefined || request.url.includes(url)), limit);
		return {
			entries: entries.map(({ redirectedFrom, fromCache, headers, timings, ...summary }) => summary),
			...counts,
		};
	}

	/** Searches all tabs, because request IDs are unique. */
	findRequest(id: string) {
		for (const [page, { network }] of this.#tabs) {
			const request = network.find((candidate) => candidate.id === id);
			if (request) return { page, request };
		}
		throw new FirefoxError(
			`No recorded request has the ID ${id}. Run \`firefox network\` to list the requests of a tab.`,
		);
	}

	clearNetwork(page: Page) {
		this.#eventsOf(page).network.clear();
	}
}
