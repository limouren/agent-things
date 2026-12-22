import type { Frame, Page } from "puppeteer-core";
import { withTimeout } from "./browser-runtime.ts";
import { FirefoxError } from "./ipc.ts";
import { callIsolated, type PageResult, type RemoteNode, remoteNode } from "./isolated-page.ts";
import type { PickedElement } from "./protocol.ts";

type PickOutcome =
	| { status: "picked"; elements: Omit<PickedElement, "ref">[] }
	| { status: "cancelled" }
	| { status: "navigated" };

/** The isolated realm keeps its own globals, so the page cannot see or call this. */
type PickerGlobal = typeof globalThis & { cancelPick?: () => void };

function showPicker(prompt: string) {
	return new Promise<PageResult>((resolve) => {
		const originalOutlines = new Map<HTMLElement, string>();
		const overlay = document.createElement("div");
		overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";

		const highlight = document.createElement("div");
		highlight.style.cssText = "position:absolute;border:2px solid #3b82f6;background:rgba(59,130,246,.1);transition:all .1s";
		overlay.appendChild(highlight);

		const banner = document.createElement("div");
		banner.style.cssText = "position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#1f2937;color:white;padding:12px 24px;border-radius:8px;font:14px sans-serif;box-shadow:0 4px 12px rgba(0,0,0,.3);pointer-events:auto;z-index:2147483647";

		const updateBanner = () => {
			banner.textContent = `${prompt} (${originalOutlines.size} selected, Cmd/Ctrl+click to add, Enter to finish, ESC to cancel)`;
		};
		updateBanner();
		document.body.append(banner, overlay);

		const htmlWithoutInputValues = (element: Element) => {
			// Custom elements do not run their constructors in a separate document.
			const copy = document.implementation.createHTMLDocument().importNode(element, true);
			for (const input of [copy, ...copy.querySelectorAll("input")]) {
				if (input.matches("input:not([type=button], [type=submit], [type=reset], [type=checkbox], [type=radio])")) {
					input.removeAttribute("value");
				}
			}
			return copy.outerHTML;
		};

		const classOf = (element: Element) => element.getAttribute("class")?.trim() ?? "";

		const parentOf = (element: Element) => {
			const root = element.getRootNode();
			return element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
		};

		const describe = (element: Element) => {
			const parents = [];
			for (let current = parentOf(element); current && current !== document.body; current = parentOf(current)) {
				const id = current.id ? `#${current.id}` : "";
				const classes = classOf(current) ? `.${classOf(current).split(/\s+/).join(".")}` : "";
				parents.push(`${current.tagName.toLowerCase()}${id}${classes}`);
			}
			return {
				tag: element.tagName.toLowerCase(),
				id: element.id || null,
				class: classOf(element) || null,
				text: element.textContent?.trim().slice(0, 200) || null,
				html: htmlWithoutInputValues(element).slice(0, 500),
				parents: parents.join(" > "),
			};
		};

		const elementAt = ({ clientX, clientY }: MouseEvent) => {
			let element = document.elementFromPoint(clientX, clientY);
			while (element?.shadowRoot) {
				const inner = element.shadowRoot.elementFromPoint(clientX, clientY);
				if (!inner || inner === element) break;
				element = inner;
			}
			if (!element || overlay.contains(element) || banner.contains(element)) return undefined;
			return element as HTMLElement;
		};

		const finish = (outcome: PickOutcome, elements: Element[] = []) => {
			document.removeEventListener("mousemove", onMove, true);
			document.removeEventListener("click", onClick, true);
			document.removeEventListener("keydown", onKey, true);
			window.removeEventListener("pagehide", onPageHide);
			overlay.remove();
			banner.remove();
			for (const [element, outline] of originalOutlines) element.style.outline = outline;
			delete (globalThis as PickerGlobal).cancelPick;
			resolve([JSON.stringify(outcome), ...elements]);
		};

		const pick = (elements: HTMLElement[]) => {
			// Remove the selection outlines before the HTML is copied.
			for (const element of elements) element.style.outline = originalOutlines.get(element) ?? element.style.outline;
			finish({ status: "picked", elements: elements.map(describe) }, elements);
		};

		const onMove = (event: MouseEvent) => {
			const rect = elementAt(event)?.getBoundingClientRect();
			if (!rect) return;
			highlight.style.top = `${rect.top}px`;
			highlight.style.left = `${rect.left}px`;
			highlight.style.width = `${rect.width}px`;
			highlight.style.height = `${rect.height}px`;
		};

		const onClick = (event: MouseEvent) => {
			// The page can create its own events, but only the user can pick.
			if (!event.isTrusted || banner.contains(event.target as Node)) return;
			event.preventDefault();
			event.stopPropagation();
			const element = elementAt(event);
			if (!element) return;

			if (event.metaKey || event.ctrlKey) {
				if (!originalOutlines.has(element)) {
					originalOutlines.set(element, element.style.outline);
					element.style.outline = "3px solid #10b981";
					updateBanner();
				}
				return;
			}
			pick(originalOutlines.size > 0 ? [...originalOutlines.keys()] : [element]);
		};

		const onKey = (event: KeyboardEvent) => {
			if (!event.isTrusted) return;
			if (event.key === "Escape") {
				event.preventDefault();
				finish({ status: "cancelled" });
			} else if (event.key === "Enter" && originalOutlines.size > 0) {
				event.preventDefault();
				pick([...originalOutlines.keys()]);
			}
		};

		const onPageHide = () => finish({ status: "navigated" });

		(globalThis as PickerGlobal).cancelPick = () => finish({ status: "cancelled" });
		document.addEventListener("mousemove", onMove, true);
		document.addEventListener("click", onClick, true);
		document.addEventListener("keydown", onKey, true);
		window.addEventListener("pagehide", onPageHide);
	});
}

function navigatedError() {
	return new FirefoxError("The page changed before the user picked an element.");
}

/** Waits for the user. Removes the picker if the time ends, the signal aborts or the page changes. */
export async function pickElements(
	page: Page,
	{ message, timeoutMs, signal }: { message: string; timeoutMs: number; signal: AbortSignal },
): Promise<{ element: Omit<PickedElement, "ref">; node: RemoteNode }[] | null> {
	// The client can disconnect before the picker opens. A later listener does not run for that.
	signal.throwIfAborted();
	const frame = page.mainFrame();
	const { promise: interrupted, reject: interrupt } = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => interrupt(new FirefoxError(`The user did not pick an element within ${timeoutMs / 1000} seconds.`)),
		timeoutMs,
	);
	const onAbort = () => interrupt(new FirefoxError("The pick command ended before the user picked an element."));
	const onClose = () => interrupt(new FirefoxError("The tab closed before the user picked an element."));
	const onNavigated = async (navigated: Frame) => {
		if (navigated !== frame) return;
		try {
			// A change of only the URL fragment also triggers this event, but keeps the picker.
			const { data: pickerIsOpen } = await callIsolated(frame, () => [JSON.stringify("cancelPick" in globalThis)]);
			if (!pickerIsOpen) interrupt(navigatedError());
		} catch (error) {
			interrupt(error);
		}
	};
	signal.addEventListener("abort", onAbort);
	page.on("close", onClose);
	page.on("framenavigated", onNavigated);

	const picking = callIsolated(frame, showPicker, message);
	try {
		const { data, nodes } = await Promise.race([picking, interrupted]);
		const outcome: PickOutcome = data;
		if (outcome.status === "navigated") throw navigatedError();
		if (outcome.status === "cancelled") return null;
		return outcome.elements.map((element, index) => ({ element, node: remoteNode(nodes[index]) }));
	} catch (error) {
		picking.catch(() => {});
		if (!page.isClosed()) {
			const removal = callIsolated(frame, () => {
				(globalThis as PickerGlobal).cancelPick?.();
				return ["null"];
			});
			// A page that shows a dialog removes the picker after the dialog closes. Do not block other commands.
			await withTimeout(removal, 2_000, "Removing the picker").catch((failure) => console.error(failure));
		}
		throw error;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
		page.off("close", onClose);
		page.off("framenavigated", onNavigated);
	}
}
