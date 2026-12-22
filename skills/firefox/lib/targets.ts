import type { ElementHandle, Frame, Page } from "puppeteer-core";
import { withTimeout } from "./browser-runtime.ts";
import { FirefoxError } from "./ipc.ts";
import { callIsolated, elementHandle, type RemoteNode } from "./isolated-page.ts";
import type { ElementTarget } from "./protocol.ts";

interface ElementLocation {
	frame: Frame;
	node: RemoteNode;
}

async function isCurrent({ frame, node }: ElementLocation) {
	if (frame.detached) return false;
	try {
		const { data } = await callIsolated(
			frame,
			// Going back can restore an earlier document, which keeps its nodes connected while it is not shown.
			(element: Element) => [JSON.stringify(element.isConnected && element.ownerDocument === document)],
			node,
		);
		return data as boolean;
	} catch (error) {
		// Firefox forgets the nodes of documents that it discarded.
		if (frame.detached || (error instanceof Error && /no such (node|frame)/.test(error.message))) return false;
		throw error;
	}
}

/** Below this size, a tab keeps the references of elements that the page removed. */
const MIN_PRUNE_SIZE = 1000;

class TabReferences {
	#locations = new Map<string, ElementLocation>();
	#refs = new Map<string, string>();
	#pruneSize = MIN_PRUNE_SIZE;

	constructor(page: Page) {
		page.on("framedetached", () => {
			for (const [ref, { frame }] of this.#locations) {
				if (frame.detached) this.#delete(ref);
			}
		});
		// A change of only the URL fragment also triggers this event, so check each element.
		page.on("framenavigated", (navigated) => this.#prune((frame) => frame === navigated));
	}

	get size() {
		return this.#locations.size;
	}

	find(ref: string) {
		return this.#locations.get(ref);
	}

	refFor(location: ElementLocation, createRef: () => string) {
		const { sharedId } = location.node;
		let ref = this.#refs.get(sharedId);
		if (!ref) {
			ref = createRef();
			this.#refs.set(sharedId, ref);
			this.#locations.set(ref, location);
		}
		return ref;
	}

	/** Pages can replace elements without navigation. Waiting for the size to double keeps the average cost low. */
	async pruneIfLarge() {
		if (this.size < this.#pruneSize) return;
		await this.#prune(() => true);
		this.#pruneSize = Math.max(MIN_PRUNE_SIZE, this.size * 2);
	}

	#delete(ref: string) {
		const location = this.#locations.get(ref);
		if (!location) return;
		this.#locations.delete(ref);
		this.#refs.delete(location.node.sharedId);
	}

	async #prune(includes: (frame: Frame) => boolean) {
		const checks = [...this.#locations]
			.filter(([, { frame }]) => includes(frame))
			.map(async ([ref, location]) => {
				if (!await isCurrent(location)) this.#delete(ref);
			});
		// A frame that does not answer keeps its references, and must not block commands.
		await withTimeout(Promise.all(checks), 5_000, "Checking element references").catch((error) => console.error(error));
	}
}

/** Gives elements short references and resolves them. The page cannot access the references. */
export class ElementTargets {
	#tabs = new Map<Page, TabReferences>();
	#count = 0;

	/** References are unique across tabs, so that one from another tab cannot match by accident. */
	refFor(page: Page, frame: Frame, node: RemoteNode) {
		let tab = this.#tabs.get(page);
		if (!tab) {
			tab = new TabReferences(page);
			this.#tabs.set(page, tab);
			page.once("close", () => this.#tabs.delete(page));
		}
		return tab.refFor({ frame, node }, () => `e${this.#count += 1}`);
	}

	/** Call this before a command adds references. */
	async pruneIfLarge(page: Page) {
		await this.#tabs.get(page)?.pruneIfLarge();
	}

	/** The number of references that the tab keeps. */
	countFor(page: Page) {
		return this.#tabs.get(page)?.size ?? 0;
	}

	#wasRemoved(ref: string) {
		const wasIssued = Number(ref.slice(1)) <= this.#count;
		return wasIssued && ![...this.#tabs.values()].some((tab) => tab.find(ref));
	}

	/** The handle stays bound to the element. Actions on it fail if the page removes or replaces the element. */
	async resolve(page: Page, target: ElementTarget, { unique = false } = {}): Promise<ElementHandle<Element>> {
		if (target.ref === undefined) {
			const { selector } = target;
			const [element, ...others] = unique ? await page.$$(selector) : [await page.$(selector)];
			if (!element) throw new FirefoxError(`No element matches selector: ${selector}`);
			if (others.length > 0) {
				throw new FirefoxError(
					`${others.length + 1} elements match selector: ${selector}. Use a reference or a more specific selector.`,
				);
			}
			return element;
		}

		const location = this.#tabs.get(page)?.find(target.ref);
		if (location ? !await isCurrent(location) : this.#wasRemoved(target.ref)) {
			throw new FirefoxError(`${target.ref} is no longer on the page. Run \`firefox snapshot\` for current references.`);
		}
		if (!location) {
			throw new FirefoxError(
				`This tab has no element ${target.ref}. Use --tab ID if the reference is from another tab, or run \`firefox snapshot\`.`,
			);
		}
		return elementHandle(location.frame, location.node);
	}
}
