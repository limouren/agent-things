import { setTimeout as sleep } from "node:timers/promises";
import type { Dialog, Frame, Page } from "puppeteer-core";
import { withTimeout } from "./browser-runtime.ts";
import { FirefoxError } from "./ipc.ts";
import { callIsolated, type PageResult } from "./isolated-page.ts";
import type { WaitCondition } from "./protocol.ts";

/** Runs in the page. */
function showsText(expected: string): PageResult {
	const textOf = (element: Element): string => {
		const { display, visibility } = getComputedStyle(element);
		if (display !== "contents" && !element.checkVisibility({ opacityProperty: true })) return "";
		if (element.matches("select, textarea")) return "";
		if (element.localName === "br") return " ";
		const assigned = element.localName === "slot" ? (element as HTMLSlotElement).assignedNodes() : [];
		const content = assigned.length > 0 ? assigned : [...(element.shadowRoot ?? element).childNodes];
		const text = content.map((node) => {
			if (node.nodeType === Node.ELEMENT_NODE) return textOf(node as Element);
			return node.nodeType === Node.TEXT_NODE && visibility === "visible" ? (node as Text).data : "";
		}).join("");
		return ["inline", "contents"].includes(display) ? text : ` ${text} `;
	};
	const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
	const root = document.body ?? document.documentElement;
	return [JSON.stringify(root !== null && normalize(textOf(root)).includes(normalize(expected)))];
}

/** Runs in the page. */
function showsSelector(selector: string): PageResult {
	const roots: (Document | ShadowRoot)[] = [document];
	for (const root of roots) {
		for (const match of root.querySelectorAll(selector)) {
			if (match.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return ["true"];
		}
		for (const element of root.querySelectorAll("*")) {
			if (element.shadowRoot) roots.push(element.shadowRoot);
			if (element.localName !== "iframe" && element.localName !== "frame") continue;
			const child = (element as HTMLIFrameElement).contentDocument;
			if (child && element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) roots.push(child);
		}
	}
	return ["false"];
}

/** Returns undefined if the frame does not answer. */
async function frameShowsText(frame: Frame, text: string): Promise<boolean | undefined> {
	const answer = callIsolated(frame, showsText, text);
	if (!frame.parentFrame()) return (await answer).data;
	try {
		return (await withTimeout(answer, 5_000, "Reading a frame")).data;
	} catch (error) {
		if (frame.detached) return false;
		console.error(error);
		return undefined;
	}
}

async function isMet(page: Page, { text, selector, url, gone = false }: WaitCondition) {
	if (url !== undefined) return page.url().includes(url);
	if (selector !== undefined) {
		return (await callIsolated(page.mainFrame(), showsSelector, selector)).data !== gone;
	}
	const answers = await Promise.all(page.frames().map((frame) => frameShowsText(frame, text!)));
	return gone ? answers.every((answer) => answer === false) : answers.includes(true);
}

function describe({ text, selector, url, gone }: WaitCondition) {
	if (url !== undefined) return `a URL that contains ${JSON.stringify(url)}`;
	const subject = text === undefined ? `an element that matches ${selector}` : `the text ${JSON.stringify(text)}`;
	return `${subject} to ${gone ? "disappear" : "appear"}`;
}

export async function waitUntil(
	page: Page,
	condition: WaitCondition,
	{ timeoutMs, signal }: { timeoutMs: number; signal: AbortSignal },
) {
	signal.throwIfAborted();
	const { promise: interrupted, reject: interrupt } = Promise.withResolvers<never>();
	const timeoutError = () => new FirefoxError(`Waited ${timeoutMs} ms for ${describe(condition)}.`);
	// A zero timeout allows one browser round trip, but no polling.
	const timer = setTimeout(() => interrupt(timeoutError()), timeoutMs || 5_000);
	const onAbort = () => interrupt(signal.reason);
	const onClose = () => interrupt(new FirefoxError(`The tab closed during the wait for ${describe(condition)}.`));
	// The condition usually depends on scripts, which do not run while the page shows a dialog.
	const onDialog = (dialog: Dialog) => interrupt(new FirefoxError(
		`The page opened a dialog (${dialog.type()}) during the wait for ${describe(condition)}. `
		+ "Run `firefox dialog accept` or `firefox dialog dismiss`, then wait again.",
	));
	signal.addEventListener("abort", onAbort);
	page.on("dialog", onDialog);
	page.on("close", onClose);
	try {
		while (!await Promise.race([interrupted, isMet(page, condition)])) {
			if (timeoutMs === 0) throw timeoutError();
			await Promise.race([interrupted, sleep(100)]);
		}
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
		page.off("close", onClose);
		page.off("dialog", onDialog);
	}
}
