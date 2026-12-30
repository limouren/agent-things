import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { ElementHandle, Frame, Keyboard, KeyInput, Page } from "puppeteer-core";
import { FirefoxError } from "./ipc.ts";
import { callIsolated, childFrame, frameInput, handleNode, type PageResult, type RemoteNode } from "./isolated-page.ts";

/** An element that receives input. */
export interface ActionTarget {
	/** How the caller identified the element. */
	name: string;
	handle: ElementHandle<Element>;
	frame: Frame;
	node: RemoteNode;
}

export function actionTarget(name: string, handle: ElementHandle<Element>): ActionTarget {
	return { name, handle, frame: handle.frame, node: handleNode(handle) };
}

interface Point {
	x: number;
	y: number;
}

/** The isolated realm keeps its own globals, so the page cannot see this. */
type DragGlobal = typeof globalThis & { dragData?: DataTransfer | null };

/** Finds a point where the element, and not something on top of it, receives the mouse. Runs in the page. */
function findPoint(element: Element, mayScroll: boolean): PageResult {
	const elementAt = (x: number, y: number) => {
		let hit = document.elementFromPoint(x, y);
		while (hit?.shadowRoot) {
			const inner = hit.shadowRoot.elementFromPoint(x, y);
			if (!inner || inner === hit) break;
			hit = inner;
		}
		return hit;
	};
	const labels: Node[] = [...(element as HTMLInputElement).labels ?? []];
	const receives = (hit: Element) => {
		let node: Node | null = hit;
		while (node) {
			if (node === element || labels.includes(node)) return true;
			node = (node as Element).assignedSlot ?? node.parentNode ?? (node as ShadowRoot).host ?? null;
		}
		return false;
	};

	let cover: Element | null = null;
	for (const position of mayScroll ? [undefined, "nearest", "center"] as const : [undefined]) {
		if (position) element.scrollIntoView({ block: position, inline: position, behavior: "instant" });
		// An element without its own box, for example one with "display: contents", can have children with boxes.
		for (const rect of [element, ...element.children].flatMap((box) => [...box.getClientRects()])) {
			const [left, right] = [Math.max(rect.left, 0), Math.min(rect.right, innerWidth)];
			const [top, bottom] = [Math.max(rect.top, 0), Math.min(rect.bottom, innerHeight)];
			if (right - left < 1 || bottom - top < 1) continue;
			const [x, y] = [Math.round((left + right) / 2), Math.round((top + bottom) / 2)];
			const hit = elementAt(x, y);
			if (hit && receives(hit)) return [JSON.stringify({ x, y })];
			cover = hit;
		}
	}
	if (cover) {
		const name = `${cover.localName}${cover.id && `#${cover.id}`}`;
		return [JSON.stringify({ problem: `is covered by another element (${name}).` })];
	}
	const problem = mayScroll
		? "has no visible area."
		: "does not fit in the window together with the other element. Use `firefox viewport` to set a larger size.";
	return [JSON.stringify({ problem })];
}

/** Focuses a text field, or sets the value of a control that takes no typed text. Runs in the page. */
function prepareText(element: Element, text: string, replace: boolean): PageResult {
	const NOT_TEXT = ["button", "checkbox", "file", "hidden", "image", "radio", "reset", "submit"];
	const SET_AS_A_WHOLE = ["color", "date", "datetime-local", "month", "range", "time", "week"];
	const reject = (problem: string): PageResult => [JSON.stringify({ problem })];
	const finish = (needsTyping: boolean): PageResult => [JSON.stringify({ needsTyping })];
	const reportChange = () => {
		element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
		element.dispatchEvent(new Event("change", { bubbles: true }));
	};

	if (element.matches(":disabled")) return reject("is disabled.");
	if (element.localName === "select") {
		if (!replace) return reject("is a list. Use `firefox fill` to select an option.");
		const select = element as HTMLSelectElement;
		const options = [...select.options];
		const sameLabel = options.filter(({ label }) => label === text);
		const matches = sameLabel.length > 0 ? sameLabel : options.filter(({ value }) => value === text);
		if (matches.length === 0) return reject("has no option with this label or value.");
		if (matches.length > 1) return reject("has several options with this label or value.");
		if (matches[0].matches(":disabled")) return reject("has this option, but the option is disabled.");
		select.focus();
		select.selectedIndex = matches[0].index;
		reportChange();
		return finish(false);
	}

	const isEditor = (element as HTMLElement).isContentEditable;
	const input = element as HTMLInputElement;
	const inputType = element.localName === "input" ? input.type : undefined;
	if (!isEditor && !element.matches("input, textarea") || inputType && NOT_TEXT.includes(inputType)) {
		return reject("is not a text field.");
	}
	if (input.readOnly) return reject("is read-only.");
	if (inputType && SET_AS_A_WHOLE.includes(inputType)) {
		if (!replace) return reject("takes no typed text. Use `firefox fill`.");
		const previous = input.value;
		input.focus();
		input.value = text;
		if (input.value !== text.toLowerCase() && input.value !== text) {
			input.value = previous;
			return reject(`does not accept this value. Use the HTML value format for type "${inputType}".`);
		}
		reportChange();
		return finish(false);
	}
	if (replace && inputType && text.includes("\n")) return reject("takes only one line of text.");

	input.focus();
	const isFocused = document.hasFocus()
		&& (element.getRootNode() as Document | ShadowRoot).activeElement === element;
	if (!isFocused) {
		return reject("did not take the focus.");
	}
	if (replace) {
		if (isEditor) document.execCommand("selectAll");
		else input.select();
	}
	return finish(true);
}

/** Never put text for a field in an error, because it can be a secret. */
function rejectProblem({ name }: ActionTarget, data: { problem?: string }) {
	if (data.problem) throw new FirefoxError(`${name} ${data.problem}`);
}

async function hasFocus(page: Page): Promise<boolean> {
	return (await callIsolated(page.mainFrame(), () => [JSON.stringify(document.hasFocus())])).data;
}

export async function showPage(page: Page) {
	if (!await hasFocus(page)) await page.bringToFront();
}

/** Without the focus, a page gets no focus events, and Firefox ignores typing in rich text editors. */
async function requireFocus(page: Page) {
	const deadline = Date.now() + 1_000;
	while (!await hasFocus(page)) {
		if (Date.now() > deadline) {
			throw new FirefoxError(
				"Cannot type, because the focus is outside the page, for example in the address bar. "
				+ "Click in the page in Firefox, or use `firefox open URL --new` to continue in a new tab.",
			);
		}
		await sleep(50);
	}
}

async function reachablePoint(target: ActionTarget, { mayScroll = true } = {}): Promise<Point> {
	const { data } = await callIsolated(target.frame, findPoint, target.node, mayScroll);
	rejectProblem(target, data);
	return data;
}

export async function clickElement(page: Page, target: ActionTarget, double = false) {
	const { data: isDisabled } = await callIsolated(
		target.frame,
		(element: Element) => [JSON.stringify(element.matches(":disabled"))],
		target.node,
	);
	if (isDisabled) throw new FirefoxError(`${target.name} is disabled.`);
	const { x, y } = await reachablePoint(target);
	await frameInput(page, target.frame).mouse.click(x, y, { count: double ? 2 : 1 });
}

export async function hoverElement(page: Page, target: ActionTarget) {
	const { x, y } = await reachablePoint(target);
	await frameInput(page, target.frame).mouse.move(x, y);
}

/**
 * Firefox starts an HTML drag for simulated input, but does not send the events that end it (last checked with
 * Firefox 159). Runs in the page. Returns false if the page did not start an HTML drag.
 */
function finishHtmlDrag(source: Element, destination: Element, clientX: number, clientY: number): PageResult {
	const { dragData: dataTransfer } = globalThis as DragGlobal;
	if (!dataTransfer) return ["false"];
	const init = { bubbles: true, cancelable: true, composed: true, clientX, clientY, dataTransfer };
	const target = (destination.getRootNode() as Document | ShadowRoot).elementFromPoint(clientX, clientY) ?? destination;
	target.dispatchEvent(new DragEvent("dragenter", init));
	const acceptsDrop = !target.dispatchEvent(new DragEvent("dragover", init));
	target.dispatchEvent(new DragEvent(acceptsDrop ? "drop" : "dragleave", init));
	source.dispatchEvent(new DragEvent("dragend", init));
	return ["true"];
}

export async function dragElement(page: Page, source: ActionTarget, destination: ActionTarget) {
	const { frame } = source;
	if (frame !== destination.frame) throw new FirefoxError("Both elements must be in the same frame.");
	await reachablePoint(source);
	const to = await reachablePoint(destination);
	// Showing the destination can scroll the source.
	const from = await reachablePoint(source, { mayScroll: false });

	await callIsolated(frame, () => {
		(globalThis as DragGlobal).dragData = undefined;
		const remember = (event: DragEvent) => { (globalThis as DragGlobal).dragData = event.dataTransfer; };
		addEventListener("dragstart", remember, { capture: true, once: true });
		addEventListener("mouseup", () => removeEventListener("dragstart", remember, true), { capture: true, once: true });
		return ["null"];
	});
	const { mouse } = frameInput(page, frame);
	await mouse.move(from.x, from.y);
	await mouse.down();
	try {
		// Pages start a drag only after the mouse moves some pixels.
		const distance = Math.hypot(to.x - from.x, to.y - from.y) || 1;
		const start = Math.min(1, 10 / distance);
		await mouse.move(from.x + (to.x - from.x) * start, from.y + (to.y - from.y) * start, { steps: 2 });
		const { data: isFinished } = await callIsolated(
			frame, finishHtmlDrag, source.node, destination.node, to.x, to.y,
		);
		if (!isFinished) await mouse.move(to.x, to.y, { steps: 10 });
	} finally {
		await mouse.up();
	}
}

async function press(keyboard: Keyboard, modifiers: KeyInput[], key: KeyInput) {
	try {
		for (const modifier of modifiers) await keyboard.down(modifier);
		await keyboard.press(key);
	} finally {
		for (const modifier of modifiers.toReversed()) await keyboard.up(modifier);
	}
}

/** With `replace`, the text replaces the current value. Otherwise it goes to the insertion point. */
export async function enterText(page: Page, target: ActionTarget | undefined, value: string, { replace }: { replace: boolean }) {
	await requireFocus(page);
	const text = value.replace(/\r\n?/g, "\n");
	if (!target) {
		const frame = await focusedFrame(page);
		await frameInput(page, frame).keyboard.type(text);
		return;
	}
	const { data } = await callIsolated(target.frame, prepareText, target.node, text, replace);
	rejectProblem(target, data);
	if (!data.needsTyping) return;

	const { keyboard } = frameInput(page, target.frame);
	if (!replace) {
		if (text) await keyboard.type(text);
		return;
	}
	if (!text) await keyboard.press("Delete");
	for (const [index, line] of text.split("\n").entries()) {
		// Enter alone submits the text in many chat fields.
		if (index > 0) await press(keyboard, ["Shift"], "Enter");
		if (line) await keyboard.type(line);
	}
}

async function focusedFrame(page: Page) {
	let frame = page.mainFrame();
	while (true) {
		const { nodes: [window] } = await callIsolated(frame, () => {
			let element = document.activeElement;
			while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
			const { contentWindow } = (element ?? {}) as HTMLIFrameElement;
			return contentWindow ? ["null", contentWindow] : ["null"];
		});
		const child = window && childFrame(frame, window);
		if (!child) return frame;
		frame = child;
	}
}

const MODIFIERS = new Map<string, KeyInput>([
	["ctrl", "Control"], ["control", "Control"], ["shift", "Shift"], ["alt", "Alt"],
	["meta", "Meta"], ["cmd", "Meta"], ["command", "Meta"], ["win", "Meta"], ["super", "Meta"],
]);

/** Presses a key such as "Enter" or "Control+Shift+a", in the element or else where the focus is. */
export async function pressKey(page: Page, combination: string, target?: ActionTarget) {
	await requireFocus(page);
	const modifiers: KeyInput[] = [];
	let key = combination;
	while (key.includes("+") && key !== "+") {
		const separator = key.indexOf("+");
		const modifier = MODIFIERS.get(key.slice(0, separator).toLowerCase());
		if (!modifier) throw new FirefoxError("Unknown key modifier.");
		modifiers.push(modifier);
		key = key.slice(separator + 1);
	}
	if (target) {
		const { data: isFocused } = await callIsolated(target.frame, (element: Element) => {
			(element as HTMLElement).focus();
			return [JSON.stringify((element.getRootNode() as Document | ShadowRoot).activeElement === element)];
		}, target.node);
		if (!isFocused) throw new FirefoxError(`${target.name} did not take the focus.`);
	}
	const { keyboard } = frameInput(page, target?.frame ?? await focusedFrame(page));
	await press(keyboard, modifiers, (key === "Space" ? " " : key) as KeyInput);
}

export async function checkUploadFile(path: string) {
	try {
		await access(path, constants.R_OK);
		if ((await stat(path)).isFile()) return;
	} catch (error) {
		throw new FirefoxError(`Cannot read ${path} (${(error as NodeJS.ErrnoException).code}).`, { cause: error });
	}
	throw new FirefoxError(`${path} is not a file.`);
}

export async function uploadFile(target: ActionTarget, path: string) {
	const { data } = await callIsolated(target.frame, (element: Element) => {
		const problem = !element.matches("input[type=file]")
			? "is not a file control. Use the element with the role \"file\" from `firefox snapshot`."
			: element.matches(":disabled") ? "is disabled." : undefined;
		return [JSON.stringify({ problem })];
	}, target.node);
	rejectProblem(target, data);
	await (target.handle as ElementHandle<HTMLInputElement>).uploadFile(path);
}
