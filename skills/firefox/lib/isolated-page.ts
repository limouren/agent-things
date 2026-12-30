import type { Browser, ElementHandle, Frame, Page } from "puppeteer-core";
import { isSecretProperty, REDACTED } from "./redaction.ts";

/** Identifies one DOM node. Firefox never gives the ID of a node to a different node. */
export interface RemoteNode {
	sharedId: string;
}

/** What a page function returns: JSON data, then DOM nodes and frame windows. */
export type PageResult = [json: string, ...nodes: (Element | Window)[]];

type RemoteArguments<A extends unknown[]> = {
	[K in keyof A]: A[K] extends Element ? RemoteNode : A[K] extends Element | null ? RemoteNode | null : A[K];
};

type RemoteValue =
	| { type: "string"; value: string }
	| { type: "node"; sharedId: string }
	| { type: "window"; value: { context: string } };

type CallResult =
	| { type: "success"; result: { value: [{ type: "string"; value: string }, ...RemoteValue[]] } }
	| { type: "exception"; exceptionDetails: { text: string } };

export interface LogValue {
	type: string;
	/** An array for lists and objects. The entries of an object are pairs. Missing if Firefox does not serialize it. */
	value?: unknown;
}

export function plainValue({ type, value }: LogValue, remainingDepth: number): unknown {
	if (type === "null") return null;
	if (Array.isArray(value)) {
		if (remainingDepth === 0) return "…";
		// Other types are lists, for example a NodeList.
		if (type !== "object" && type !== "map") return value.map((item) => plainValue(item, remainingDepth - 1));
		return Object.fromEntries(value.map(([key, item]) => {
			const name = typeof key === "string" ? key : JSON.stringify(plainValue(key, remainingDepth - 1));
			return [name, isSecretProperty(name) ? REDACTED : plainValue(item, remainingDepth - 1)];
		}));
	}
	return value === undefined || typeof value === "object" ? `[${type}]` : value;
}

export interface LogEntry {
	type: "console" | "javascript";
	/** Only for console messages. */
	method?: string;
	args?: LogValue[];
	level: "debug" | "info" | "warn" | "error";
	text: string | null;
	timestamp: number;
	stackTrace?: { callFrames: { functionName: string; url: string; lineNumber: number; columnNumber: number }[] };
}

/** A dialog that the page opened. */
export interface UserPrompt {
	info: { type: string; message: string; defaultValue?: string };
	/** True after an answer, and after the page or the user closed the dialog in another way. */
	closed: boolean;
	once(event: "closed", handler: () => void): void;
	handle(answer: { accept: boolean; userText?: string }): Promise<unknown>;
}

interface BidiConnection {
	send(method: string, params: object, timeoutMs?: number): Promise<unknown>;
	on<T>(event: string, handler: (params: T) => void): void;
	emit(event: string, params: object): void;
}

/**
 * The parts of Puppeteer's BiDi implementation that its public types omit. The public API evaluates code only in
 * the page's own realm, where the page can replace DOM methods, and does not expose node IDs.
 */
interface BidiFrame {
	_id: string;
	browsingContext: {
		on(event: "log", handler: (event: { entry: LogEntry }) => void): void;
		on(event: "userprompt", handler: (event: { userPrompt: UserPrompt }) => void): void;
	};
	isolatedRealm(): {
		createHandle(value: RemoteNode & { type: "node" }): ElementHandle<Element>;
		realm: {
			callFunction(
				declaration: string,
				awaitPromise: boolean,
				options: { arguments: object[]; serializationOptions: { maxDomDepth: number } },
			): Promise<CallResult>;
		};
	};
}

function bidi(frame: Frame) {
	return frame as unknown as BidiFrame;
}

function serializeArgument(value: unknown) {
	if (value === null) return { type: "null" };
	if (typeof value === "object") return value;
	return { type: typeof value, value };
}

/** Runs a self-contained function with DOM access in a realm that the page cannot read or change. */
export async function callIsolated<A extends (Element | string | number | boolean | null)[]>(
	frame: Frame,
	pageFunction: (...args: A) => PageResult | Promise<PageResult>,
	...args: RemoteArguments<A>
) {
	const response = await bidi(frame).isolatedRealm().realm.callFunction(pageFunction.toString(), true, {
		arguments: args.map(serializeArgument),
		serializationOptions: { maxDomDepth: 0 },
	});
	if (response.type === "exception") throw new Error(response.exceptionDetails.text);
	const [json, ...nodes] = response.result.value;
	return { data: JSON.parse(json.value), nodes };
}

export function remoteNode(value: RemoteValue): RemoteNode {
	if (value.type !== "node") throw new Error(`Expected a DOM node, not ${value.type}`);
	return { sharedId: value.sharedId };
}

export function handleNode(handle: ElementHandle<Element>) {
	return remoteNode((handle as unknown as { remoteValue(): RemoteValue }).remoteValue());
}

export function elementHandle(frame: Frame, { sharedId }: RemoteNode) {
	return bidi(frame).isolatedRealm().createHandle({ type: "node", sharedId });
}

/**
 * Puppeteer sends all input to the main frame, and Firefox does not forward it to frames from other sites.
 * The returned devices send input directly to the frame and use its coordinates.
 */
export function frameInput(page: Page, frame: Frame) {
	const inputPage = { mainFrame: () => frame };
	const createLike = <T extends object>(device: T) =>
		new (device.constructor as new (page: typeof inputPage) => T)(inputPage);
	return { mouse: createLike(page.mouse), keyboard: createLike(page.keyboard) };
}

/** The console event of Puppeteer omits the time and the message of logged errors. */
export function onLogEntry(frame: Frame, handler: (entry: LogEntry) => void) {
	bidi(frame).browsingContext.on("log", ({ entry }) => handler(entry));
}

/** The dialog event of Puppeteer does not tell when the user closes the dialog. */
export function onUserPrompt(frame: Frame, handler: (prompt: UserPrompt) => void) {
	bidi(frame).browsingContext.on("userprompt", ({ userPrompt }) => handler(userPrompt));
}

/** Puppeteer has no API for downloads in the default browser context. */
export function bidiConnection(browser: Browser) {
	return (browser as unknown as { connection: BidiConnection }).connection;
}

export function frameId(frame: Frame) {
	return bidi(frame)._id;
}

export function childFrame(parent: Frame, window: RemoteValue) {
	if (window.type !== "window") return undefined;
	return parent.childFrames().find((frame) => frameId(frame) === window.value.context);
}
