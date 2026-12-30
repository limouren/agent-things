import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Browser, Page } from "puppeteer-core";
import { withTimeout } from "./browser-runtime.ts";
import { extractContent } from "./content.ts";
import type { Diagnostics } from "./diagnostics.ts";
import type { Dialogs } from "./dialogs.ts";
import type { Downloads } from "./downloads.ts";
import { evaluateFunction } from "./evaluate.ts";
import {
	actionTarget,
	checkUploadFile,
	clickElement,
	dragElement,
	enterText,
	hoverElement,
	pressKey,
	showPage,
	uploadFile,
} from "./interactions.ts";
import { FirefoxError } from "./ipc.ts";
import { bidiConnection, callIsolated, frameId, handleNode } from "./isolated-page.ts";
import { parsePageUrl } from "./page-url.ts";
import { pickElements } from "./picker.ts";
import type { ActionResult, BrowsingMethods, ElementTarget, TabTarget } from "./protocol.ts";
import { takeSnapshot } from "./snapshot.ts";
import { ElementTargets } from "./targets.ts";
import { waitUntil } from "./wait.ts";

type BrowsingHandlers = {
	[M in keyof BrowsingMethods]: (
		params: BrowsingMethods[M]["params"],
		signal: AbortSignal,
	) => Promise<BrowsingMethods[M]["result"]>;
};

const METHODS: Record<keyof BrowsingMethods, true> = {
	open: true,
	history: true,
	tabs: true,
	selectTab: true,
	closeTab: true,
	read: true,
	screenshot: true,
	snapshot: true,
	evaluate: true,
	pick: true,
	click: true,
	hover: true,
	fill: true,
	fillForm: true,
	type: true,
	key: true,
	drag: true,
	upload: true,
	wait: true,
	listConsole: true,
	clearConsole: true,
	listNetwork: true,
	getRequest: true,
	clearNetwork: true,
	listDialogs: true,
	answerDialog: true,
	listDownloads: true,
	waitForDownloads: true,
	clearDownloads: true,
	viewport: true,
	cookies: true,
};

async function installWebDriverMask(page: Page) {
	const mask = () => {
		const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver");
		if (!descriptor?.configurable) return;
		Object.defineProperty(Navigator.prototype, "webdriver", {
			...descriptor,
			get: () => false,
		});
	};

	await page.evaluateOnNewDocument(mask);
	await page.evaluate(mask);
}

/** Runs page operations in the tabs of the interactive Firefox. */
export class BrowsingSession implements BrowsingHandlers {
	#browser: Browser;
	#diagnostics: Diagnostics;
	#dialogs: Dialogs;
	#downloads: Downloads;
	#maskWebDriver: boolean;
	#tabIds = new WeakMap<Page, string>();
	#tabCount = 0;
	#selected: Page | undefined;
	#targets = new ElementTargets();
	#uploadDir: string | undefined;
	/** Tabs whose last action did not end yet. */
	#blockedPages = new WeakSet<Page>();

	/** Set uploadDir if Firefox can read files only from there. */
	constructor(
		browser: Browser,
		{ diagnostics, dialogs, downloads }: { diagnostics: Diagnostics; dialogs: Dialogs; downloads: Downloads },
		{ maskWebDriver, uploadDir }: { maskWebDriver: boolean; uploadDir?: string },
	) {
		this.#browser = browser;
		this.#diagnostics = diagnostics;
		this.#dialogs = dialogs;
		this.#downloads = downloads;
		this.#maskWebDriver = maskWebDriver;
		this.#uploadDir = uploadDir;
	}

	handles(method: string): method is keyof BrowsingMethods {
		return Object.hasOwn(METHODS, method);
	}

	#tabId(page: Page) {
		let id = this.#tabIds.get(page);
		if (!id) {
			this.#tabCount += 1;
			id = `t${this.#tabCount}`;
			this.#tabIds.set(page, id);
		}
		return id;
	}

	/** Also updates the selection, because the user can open and close tabs at any time. */
	async #openPages() {
		const pages = await this.#browser.pages();
		if (!this.#selected || !pages.includes(this.#selected)) {
			// Only a sole tab is a safe replacement. With several tabs, the caller must choose.
			this.#selected = pages.length === 1 ? pages[0] : undefined;
		}
		return pages;
	}

	async #targetPage(tab?: string) {
		const pages = await this.#openPages();
		if (tab !== undefined) {
			const page = pages.find((candidate) => this.#tabId(candidate) === tab);
			if (!page) throw new FirefoxError(`No open tab has the ID ${tab}. Run \`firefox tabs\` to list the tabs.`);
			return page;
		}
		if (!this.#selected) {
			throw new FirefoxError(
				"No tab is selected. Run `firefox tabs` to list the tabs, then `firefox tabs select ID` or use --tab ID.",
			);
		}
		return this.#selected;
	}

	async #pageToOpenIn({ tab, newTab }: { tab?: string; newTab?: boolean }) {
		if (tab !== undefined) return this.#targetPage(tab);
		await this.#openPages();
		if (newTab || !this.#selected) this.#selected = await this.#browser.newPage();
		return this.#selected;
	}

	async open({ url, wait, ...target }: BrowsingMethods["open"]["params"]) {
		const pageUrl = parsePageUrl(url);
		const page = await this.#pageToOpenIn(target);
		this.#dialogs.requireNone(page);
		if (this.#maskWebDriver) await installWebDriverMask(page);
		if (wait === "none") {
			// Puppeteer's goto always waits at least until DOMContentLoaded.
			const navigation = bidiConnection(this.#browser).send("browsingContext.navigate", {
				context: frameId(page.mainFrame()), url: pageUrl, wait,
			});
			const dialog = await this.#dialogs.runUntilDialog(page, withTimeout(navigation, 30_000, "Starting navigation"));
			return { tab: this.#tabId(page), url: pageUrl, started: true, dialog };
		}
		const earlierDownload = this.#downloads.latestIn(page);
		const dialog = await this.#dialogs.runUntilDialog(
			page,
			page.goto(pageUrl, { waitUntil: wait === "complete" ? "load" : "domcontentloaded", timeout: 30_000 }),
		);
		const latestDownload = this.#downloads.latestIn(page);
		const download = latestDownload === earlierDownload ? undefined : latestDownload;
		return { tab: this.#tabId(page), url: page.url(), dialog, download };
	}

	async #traverseHistory(page: Page, direction: "back" | "forward") {
		const connection = bidiConnection(this.#browser);
		const frame = page.mainFrame();
		const context = frameId(frame);
		try {
			await connection.send("browsingContext.traverseHistory", { context, delta: direction === "back" ? -1 : 1 });
		} catch (error) {
			if (error instanceof Error && error.message.includes("no such history entry")) {
				throw new FirefoxError(`Cannot go ${direction}: no such history entry.`, { cause: error });
			}
			throw error;
		}
		// Back/forward cache restores fire no DOMContentLoaded. Puppeteer would time out and keep the previous URL.
		const { data: url } = await callIsolated(frame, () => [JSON.stringify(location.href)]);
		if (url !== page.url()) {
			connection.emit("browsingContext.historyUpdated", { context, url, timestamp: Date.now() });
		}
	}

	async history({ tab, direction }: BrowsingMethods["history"]["params"]) {
		const page = await this.#targetPage(tab);
		this.#dialogs.requireNone(page);
		const navigation = withTimeout(this.#traverseHistory(page, direction), 30_000, "History navigation");
		const dialog = await this.#dialogs.runUntilDialog(page, navigation);
		return { tab: this.#tabId(page), url: page.url(), dialog };
	}

	async tabs() {
		const pages = await this.#openPages();
		return Promise.all(pages.map(async (page) => ({
			id: this.#tabId(page),
			url: page.url(),
			// One tab that is blocked or closing must not hide the others.
			title: await withTimeout(page.title(), 2_000, "Reading the tab title").catch(() => null),
			selected: page === this.#selected,
		})));
	}

	async selectTab({ tab }: { tab: string }) {
		const page = await this.#targetPage(tab);
		await page.bringToFront();
		this.#selected = page;
		return { tab, url: page.url() };
	}

	async closeTab({ tab }: { tab: string }) {
		const page = await this.#targetPage(tab);
		if ((await this.#browser.pages()).length === 1) {
			throw new FirefoxError(
				`${tab} is the only tab, and Firefox cannot close it. Run \`firefox stop\` to end the session.`,
			);
		}
		await page.close();
		// Puppeteer ignores errors from the close command.
		if (!page.isClosed()) throw new FirefoxError(`Firefox did not close tab ${tab}`);
		return { tab };
	}

	async read({ tab }: TabTarget) {
		return extractContent(await this.#targetPage(tab));
	}

	async screenshot({ tab, ref, selector, fullPage, path }: BrowsingMethods["screenshot"]["params"]) {
		const page = await this.#targetPage(tab);
		const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
		const outputPath = path ?? join(tmpdir(), `firefox-screenshot-${timestamp}.png`);
		const target = ref !== undefined ? { ref } : selector !== undefined ? { selector } : undefined;
		if (target) {
			const element = await this.#targets.resolve(page, target);
			await this.#dialogs.runWithoutDialog(page, () => element.screenshot({ path: outputPath }));
		} else {
			await page.screenshot({ path: outputPath, fullPage });
		}
		return { path: outputPath };
	}

	async snapshot({ tab, selector, limit }: BrowsingMethods["snapshot"]["params"]) {
		const page = await this.#targetPage(tab);
		const element = selector === undefined ? undefined : await this.#targets.resolve(page, { selector });
		await this.#targets.pruneIfLarge(page);
		const scope = element && { frame: element.frame, node: handleNode(element) };
		return { tab: this.#tabId(page), ...await takeSnapshot(page, this.#targets, { scope, limit }) };
	}

	async evaluate(params: BrowsingMethods["evaluate"]["params"]) {
		const page = await this.#targetPage(params.tab);
		return this.#dialogs.runWithoutDialog(page, () => evaluateFunction(page, this.#targets, params));
	}

	async pick({ tab, message, timeoutMs }: BrowsingMethods["pick"]["params"], signal: AbortSignal) {
		const page = await this.#targetPage(tab);
		this.#dialogs.requireNone(page);
		// The user must see the prompt.
		await page.bringToFront();
		await this.#targets.pruneIfLarge(page);
		const picked = await pickElements(page, { message, timeoutMs, signal });
		return picked && picked.map(({ element, node }) => ({
			ref: this.#targets.refFor(page, page.mainFrame(), node),
			...element,
		}));
	}

	async #actionTarget(page: Page, target: ElementTarget) {
		return actionTarget(target.ref ?? target.selector, await this.#targets.resolve(page, target, { unique: true }));
	}

	/** Firefox confirms input only after the page handled it, which a dialog prevents until it closes. */
	async #act({ tab }: TabTarget, action: (page: Page) => Promise<void>): Promise<ActionResult> {
		const page = await this.#targetPage(tab);
		// Firefox would hold back the input and send it later, when the page can be different.
		this.#dialogs.requireNone(page);
		if (this.#blockedPages.has(page)) {
			throw new FirefoxError("An earlier action still runs in this tab. Try again later, or use a different tab.");
		}
		this.#blockedPages.add(page);
		const acting = showPage(page)
			.then(() => action(page))
			.finally(() => this.#blockedPages.delete(page));
		const dialog = await withTimeout(this.#dialogs.runUntilDialog(page, acting), 60_000, "The action");
		return { tab: this.#tabId(page), dialog };
	}

	async click({ tab, target, double }: BrowsingMethods["click"]["params"]) {
		return this.#act({ tab }, async (page) => clickElement(page, await this.#actionTarget(page, target), double));
	}

	async hover({ tab, target }: BrowsingMethods["hover"]["params"]) {
		return this.#act({ tab }, async (page) => hoverElement(page, await this.#actionTarget(page, target)));
	}

	async fill({ tab, target, text }: BrowsingMethods["fill"]["params"]) {
		return this.#act({ tab }, async (page) =>
			enterText(page, await this.#actionTarget(page, target), text, { replace: true }));
	}

	async fillForm({ tab, fields }: BrowsingMethods["fillForm"]["params"], signal: AbortSignal) {
		const page = await this.#targetPage(tab);
		this.#dialogs.requireNone(page);
		const id = this.#tabId(page);
		// Bind the fields before typing. A page change must not redirect a later value to a new control.
		const targets = await Promise.all(fields.map(({ target }) => this.#actionTarget(page, target)));
		let filled = 0;
		for (const [index, target] of targets.entries()) {
			signal.throwIfAborted();
			const result = await this.#act({ tab: id }, (page) => enterText(page, target, fields[index].text, { replace: true }));
			if (result.dialog) return { ...result, filled };
			filled += 1;
		}
		return { tab: id, filled };
	}

	async type({ tab, target, text, submitKey }: BrowsingMethods["type"]["params"], signal: AbortSignal) {
		return this.#act({ tab }, async (page) => {
			await enterText(page, target && await this.#actionTarget(page, target), text, { replace: false });
			if (submitKey) {
				signal.throwIfAborted();
				await pressKey(page, submitKey);
			}
		});
	}

	async key({ tab, key, target }: BrowsingMethods["key"]["params"]) {
		return this.#act({ tab }, async (page) =>
			pressKey(page, key, target && await this.#actionTarget(page, target)));
	}

	async drag({ tab, target, destination }: BrowsingMethods["drag"]["params"]) {
		return this.#act({ tab }, async (page) => dragElement(
			page,
			await this.#actionTarget(page, target),
			await this.#actionTarget(page, destination),
		));
	}

	/** The copy stays until the session ends, because the page can read the file at any time. */
	async #readablePath(path: string) {
		if (this.#uploadDir === undefined) return path;
		await mkdir(this.#uploadDir, { recursive: true });
		const copy = join(await mkdtemp(join(this.#uploadDir, "file-")), basename(path));
		await copyFile(path, copy);
		return copy;
	}

	async upload({ tab, target, path }: BrowsingMethods["upload"]["params"]) {
		await checkUploadFile(path);
		return this.#act({ tab }, async (page) =>
			uploadFile(await this.#actionTarget(page, target), await this.#readablePath(path)));
	}

	async wait({ tab, condition, timeoutMs }: BrowsingMethods["wait"]["params"], signal: AbortSignal) {
		const page = await this.#targetPage(tab);
		this.#dialogs.requireNone(page);
		await waitUntil(page, condition, { timeoutMs, signal });
		return { tab: this.#tabId(page), url: page.url() };
	}

	async listConsole({ tab, ...filter }: BrowsingMethods["listConsole"]["params"]) {
		const page = await this.#targetPage(tab);
		return { tab: this.#tabId(page), ...this.#diagnostics.listConsole(page, filter) };
	}

	async clearConsole({ tab }: TabTarget) {
		const page = await this.#targetPage(tab);
		this.#diagnostics.clearConsole(page);
		return { tab: this.#tabId(page) };
	}

	async listNetwork({ tab, ...filter }: BrowsingMethods["listNetwork"]["params"]) {
		const page = await this.#targetPage(tab);
		return { tab: this.#tabId(page), ...this.#diagnostics.listNetwork(page, filter) };
	}

	async getRequest(params: BrowsingMethods["getRequest"]["params"]) {
		const { page, request } = await this.#diagnostics.getRequest(params);
		return { tab: this.#tabId(page), ...request };
	}

	async clearNetwork({ tab }: TabTarget) {
		const page = await this.#targetPage(tab);
		this.#diagnostics.clearNetwork(page);
		return { tab: this.#tabId(page) };
	}

	async listDialogs() {
		return this.#dialogs.list().map(({ page, dialog }) => ({ tab: this.#tabId(page), ...dialog }));
	}

	async answerDialog({ tab, ...answer }: BrowsingMethods["answerDialog"]["params"]) {
		const page = await this.#targetPage(tab);
		return { tab: this.#tabId(page), dialog: await this.#dialogs.answer(page, answer) };
	}

	async listDownloads({ limit }: BrowsingMethods["listDownloads"]["params"]) {
		return this.#downloads.list(limit);
	}

	async waitForDownloads({ timeoutMs }: BrowsingMethods["waitForDownloads"]["params"], signal: AbortSignal) {
		return this.#downloads.wait({ timeoutMs, signal });
	}

	async clearDownloads() {
		this.#downloads.clear();
		return { cleared: true as const };
	}

	async viewport({ tab, viewport }: BrowsingMethods["viewport"]["params"]) {
		const page = await this.#targetPage(tab);
		await this.#dialogs.runWithoutDialog(page, () => page.setViewport(viewport));
		return page.viewport();
	}

	async cookies({ tab, showValues }: BrowsingMethods["cookies"]["params"]) {
		const cookies = await (await this.#targetPage(tab)).cookies();
		return cookies.map(({ name, value, domain, path, httpOnly, secure }) => ({
			name,
			...(showValues && { value }),
			domain,
			path,
			httpOnly: Boolean(httpOnly),
			secure,
		}));
	}
}
