import type { Browser, HTTPRequest, HTTPResponse, Page } from "puppeteer-core";
import { EventBuffer } from "./event-buffer.ts";
import { FirefoxError } from "./ipc.ts";
import { type LogEntry, onLogEntry, plainValue } from "./isolated-page.ts";
import { readBody } from "./network-body.ts";
import { watchFrames, watchPages } from "./page-events.ts";
import type {
	BrowsingMethods,
	ConsoleEntry,
	EventList,
	NetworkRequest,
	NetworkRequestDetails,
	NetworkTimings,
} from "./protocol.ts";
import { cleanText, cleanUrl, REDACTED } from "./redaction.ts";

const MAX_CONSOLE_ENTRIES = 500;
const MAX_REQUESTS = 1_000;
const MAX_FUNCTION_NAME_LENGTH = 100;
const MAX_STACK_FRAMES = 5;

/** Other headers can contain credentials or personal data. */
const RECORDED_HEADERS = [
	"accept",
	"access-control-allow-origin",
	"allow",
	"cache-control",
	"content-encoding",
	"content-length",
	"content-type",
	"location",
	"retry-after",
];

interface RecordedRequest extends NetworkRequestDetails {
	bidiId: string;
	hasPostData: boolean;
}

interface TabEvents {
	console: EventBuffer<ConsoleEntry>;
	network: EventBuffer<RecordedRequest>;
}

/** Firefox shows an object only as, for example, "Object(2)". Its arguments contain the properties. */
function consoleText({ text, args = [] }: LogEntry) {
	const objects = args.filter(({ type, value }) =>
		["object", "array", "map", "set"].includes(type) && Array.isArray(value));
	const placeholder = /\b(?:Object|Array|Map|Set)\(\d+\)/g;
	// With a different count, the page wrote such a text itself, so the order is not reliable.
	if (text?.match(placeholder)?.length !== objects.length) return text;
	return text.replace(placeholder, () => JSON.stringify(plainValue(objects.shift()!, 4)));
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

function recordedHeaders(headers: Record<string, string>) {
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
	#tabs = new Map<Page, TabEvents>();
	#requestCount = 0;

	static async attach(browser: Browser) {
		const diagnostics = new Diagnostics();
		await watchPages(browser, (page) => diagnostics.#watch(page));
		return diagnostics;
	}

	#watch(page: Page) {
		const events: TabEvents = {
			console: new EventBuffer(MAX_CONSOLE_ENTRIES),
			network: new EventBuffer(MAX_REQUESTS),
		};
		this.#tabs.set(page, events);
		page.once("close", () => this.#tabs.delete(page));

		watchFrames(page, (frame) => onLogEntry(frame, (entry) => events.console.add(consoleEntry(entry))));
		this.#watchNetwork(page, events.network);
	}

	#watchNetwork(page: Page, buffer: TabEvents["network"]) {
		const records = new WeakMap<HTTPRequest, RecordedRequest>();
		page.on("request", (request) => {
			const record: RecordedRequest = {
				bidiId: (request as HTTPRequest & { id: string }).id,
				hasPostData: request.hasPostData(),
				requestHeaders: recordedHeaders(request.headers()),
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
					headers: recordedHeaders(response.headers()),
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

	listConsole(page: Page, { level, limit }: BrowsingMethods["listConsole"]["params"]) {
		return this.#eventsOf(page).console.list((entry) => level === undefined || level.includes(entry.level), limit);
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
			entries: entries.map(({ id, time, method, url, state, status, failure, durationMs }) =>
				({ id, time, method, url, state, status, failure, durationMs })),
			...counts,
		};
	}

	async getRequest({ id, url, full = false }: BrowsingMethods["getRequest"]["params"]) {
		const lookup = url && cleanUrl(url);
		const matches = [];
		for (const [page, { network }] of this.#tabs) {
			const { entries } = network.list((record) => id ? record.id === id : record.url === lookup, MAX_REQUESTS);
			for (const record of entries) matches.push({ page, record });
		}
		if (!matches.length) {
			const target = id ? `the ID ${id}` : "that URL";
			throw new FirefoxError(`No recorded request has ${target}. Run \`firefox network\` to list the requests of a tab.`);
		}
		if (matches.length > 1) {
			throw new FirefoxError(`Multiple matches. Use a request ID: ${matches.map(({ record }) => record.id).join(", ")}`);
		}
		const [{ page, record }] = matches;
		const { bidiId, hasPostData, ...request } = record;
		// Firefox reuses the same BiDi request ID across redirects. Only the last hop owns the available body.
		if (request.headers?.location && request.status && request.status >= 300 && request.status < 400) {
			request.responseBody = "<redirect; inspect the next request>";
		} else if (!request.url.startsWith("data:")) {
			const [sent, received] = await Promise.all([
				hasPostData && readBody(page, bidiId, "request", request.requestHeaders?.["content-type"], {
					full, sensitive: request.url.includes(REDACTED),
				}),
				request.state === "finished" && readBody(page, bidiId, "response", request.headers?.["content-type"], {
					full, sensitive: false,
				}),
			]);
			if (sent) {
				request.requestBody = sent.body;
				request.requestBodyEncoding = sent.encoding;
			}
			if (received) {
				request.responseBody = received.body;
				request.responseBodyEncoding = received.encoding;
			}
		}
		return { page, request };
	}

	clearNetwork(page: Page) {
		this.#eventsOf(page).network.clear();
	}
}
