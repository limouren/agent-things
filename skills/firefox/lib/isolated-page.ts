import type { ElementHandle, Frame, Page } from "puppeteer-core";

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

/**
 * The parts of Puppeteer's BiDi implementation that its public types omit. The public API evaluates code only in
 * the page's own realm, where the page can replace DOM methods, and does not expose node IDs.
 */
interface BidiFrame {
	_id: string;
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

export function childFrame(parent: Frame, window: RemoteValue) {
	if (window.type !== "window") return undefined;
	return parent.childFrames().find((frame) => bidi(frame)._id === window.value.context);
}
