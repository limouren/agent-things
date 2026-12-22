import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "puppeteer-core";
import { withTimeout } from "./browser-runtime.ts";
import { extractContent } from "./content.ts";
import { FirefoxError } from "./ipc.ts";
import { handleNode } from "./isolated-page.ts";
import { parsePageUrl } from "./page-url.ts";
import { pickElements } from "./picker.ts";
import type { BrowsingMethods, TabTarget } from "./protocol.ts";
import { takeSnapshot } from "./snapshot.ts";
import { ElementTargets } from "./targets.ts";

type BrowsingHandlers = {
	[M in keyof BrowsingMethods]: (
		params: BrowsingMethods[M]["params"],
		signal: AbortSignal,
	) => Promise<BrowsingMethods[M]["result"]>;
};

const METHODS: Record<keyof BrowsingMethods, true> = {
	open: true,
	tabs: true,
	selectTab: true,
	closeTab: true,
	read: true,
	screenshot: true,
	snapshot: true,
	pick: true,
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
	#maskWebDriver: boolean;
	#tabIds = new WeakMap<Page, string>();
	#tabCount = 0;
	#selected: Page | undefined;
	#targets = new ElementTargets();

	constructor(browser: Browser, { maskWebDriver }: { maskWebDriver: boolean }) {
		this.#browser = browser;
		this.#maskWebDriver = maskWebDriver;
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

	async targetPage(tab?: string) {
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
		if (tab !== undefined) return this.targetPage(tab);
		await this.#openPages();
		if (newTab || !this.#selected) this.#selected = await this.#browser.newPage();
		return this.#selected;
	}

	async open({ url, ...target }: BrowsingMethods["open"]["params"]) {
		const pageUrl = parsePageUrl(url);
		const page = await this.#pageToOpenIn(target);
		if (this.#maskWebDriver) await installWebDriverMask(page);
		await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
		return { tab: this.#tabId(page), url: page.url() };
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
		const page = await this.targetPage(tab);
		await page.bringToFront();
		this.#selected = page;
		return { tab, url: page.url() };
	}

	async closeTab({ tab }: { tab: string }) {
		const page = await this.targetPage(tab);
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
		return extractContent(await this.targetPage(tab));
	}

	async screenshot({ tab, ref, selector, fullPage, path }: BrowsingMethods["screenshot"]["params"]) {
		const page = await this.targetPage(tab);
		const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
		const outputPath = path ?? join(tmpdir(), `firefox-screenshot-${timestamp}.png`);
		if (ref !== undefined) {
			await (await this.#targets.resolve(page, { ref })).screenshot({ path: outputPath });
		} else if (selector !== undefined) {
			await (await this.#targets.resolve(page, { selector })).screenshot({ path: outputPath });
		} else {
			await page.screenshot({ path: outputPath, fullPage });
		}
		return { path: outputPath };
	}

	async snapshot({ tab, selector, limit }: BrowsingMethods["snapshot"]["params"]) {
		const page = await this.targetPage(tab);
		const element = selector === undefined ? undefined : await this.#targets.resolve(page, { selector });
		await this.#targets.pruneIfLarge(page);
		const scope = element && { frame: element.frame, node: handleNode(element) };
		return { tab: this.#tabId(page), ...await takeSnapshot(page, this.#targets, { scope, limit }) };
	}

	async pick({ tab, message, timeoutMs }: BrowsingMethods["pick"]["params"], signal: AbortSignal) {
		const page = await this.targetPage(tab);
		// The user must see the prompt.
		await page.bringToFront();
		await this.#targets.pruneIfLarge(page);
		const picked = await pickElements(page, { message, timeoutMs, signal });
		return picked && picked.map(({ element, node }) => ({
			ref: this.#targets.refFor(page, page.mainFrame(), node),
			...element,
		}));
	}

	async viewport({ tab, viewport }: BrowsingMethods["viewport"]["params"]) {
		const page = await this.targetPage(tab);
		await page.setViewport(viewport);
		return page.viewport();
	}

	async cookies({ tab, showValues }: BrowsingMethods["cookies"]["params"]) {
		const cookies = await (await this.targetPage(tab)).cookies();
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
