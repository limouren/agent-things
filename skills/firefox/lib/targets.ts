import type { ElementHandle, Frame, Page } from "puppeteer-core";
import { FirefoxError } from "./ipc.ts";
import { callIsolated, elementHandle, type RemoteNode } from "./isolated-page.ts";
import type { ElementTarget } from "./protocol.ts";

interface ElementLocation {
	frame: Frame;
	node: RemoteNode;
}

class TabReferences {
	#locations = new Map<string, ElementLocation>();
	#refs = new Map<string, string>();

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

/** Gives elements short references and resolves them. The page cannot access the references. */
export class ElementTargets {
	#tabs = new WeakMap<Page, TabReferences>();
	#count = 0;

	/** References are unique across tabs, so that one from another tab cannot match by accident. */
	refFor(page: Page, frame: Frame, node: RemoteNode) {
		let tab = this.#tabs.get(page);
		if (!tab) {
			tab = new TabReferences();
			this.#tabs.set(page, tab);
		}
		return tab.refFor({ frame, node }, () => `e${this.#count += 1}`);
	}

	/** The handle stays bound to the element. Actions on it fail if the page removes or replaces the element. */
	async resolve(page: Page, target: ElementTarget): Promise<ElementHandle<Element>> {
		if (target.ref === undefined) {
			const element = await page.$(target.selector);
			if (!element) throw new FirefoxError(`No element matches selector: ${target.selector}`);
			return element;
		}

		const location = this.#tabs.get(page)?.find(target.ref);
		if (!location) {
			throw new FirefoxError(
				`This tab has no element ${target.ref}. Use --tab ID if the reference is from another tab, or run \`firefox snapshot\`.`,
			);
		}
		if (!await isCurrent(location)) {
			throw new FirefoxError(`${target.ref} is no longer on the page. Run \`firefox snapshot\` for current references.`);
		}
		return elementHandle(location.frame, location.node);
	}
}
