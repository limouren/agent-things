import type { Frame, Page } from "puppeteer-core";
import { withTimeout } from "./browser-runtime.ts";
import { callIsolated, childFrame, type PageResult, type RemoteNode, remoteNode } from "./isolated-page.ts";
import type { ElementState, PageSnapshot, SnapshotElement } from "./protocol.ts";
import type { ElementTargets } from "./targets.ts";

interface FrameElement {
	role: string;
	name?: string;
	state: ElementState;
}

interface FrameSnapshot {
	title: string;
	elements: FrameElement[];
	truncated: boolean;
}

/** Returns each element and, after it, its frame window if it is a frame. Runs in the page. */
function describeFrame(scope: Element | null, limit: number): PageResult {
	const MAX_TEXT_LENGTH = 100;
	const MAX_OPTIONS = 20;
	const CONTROL_ROLES = new Set([
		"button", "checkbox", "combobox", "file", "gridcell", "link", "listbox", "menuitem", "menuitemcheckbox",
		"menuitemradio", "option", "radio", "scrollbar", "searchbox", "slider", "spinbutton", "switch", "tab",
		"textbox", "treeitem",
	]);
	/** Roles whose content is a value or a set of other elements, not a name. */
	const ROLES_NOT_NAMED_BY_CONTENT = new Set([
		"combobox", "file", "listbox", "scrollbar", "searchbox", "slider", "spinbutton", "textbox",
	]);
	const ROLES_SHOWN_WITHOUT_NAME = new Set([
		"alertdialog", "audio", "dialog", "iframe", "meter", "progressbar", "video",
	]);
	const TAG_ROLES: Record<string, string> = {
		article: "article", aside: "complementary", audio: "audio", button: "button", dialog: "dialog",
		fieldset: "group", figure: "figure", form: "form", frame: "iframe", h1: "heading", h2: "heading",
		h3: "heading", h4: "heading", h5: "heading", h6: "heading", iframe: "iframe", img: "img", main: "main",
		meter: "meter", nav: "navigation", output: "status", progress: "progressbar", section: "region",
		summary: "button", svg: "img", table: "table", td: "cell", textarea: "textbox", th: "columnheader",
		video: "video",
	};
	const INPUT_ROLES: Record<string, string> = {
		button: "button", checkbox: "checkbox", file: "file", image: "button", number: "spinbutton", radio: "radio",
		range: "slider", reset: "button", search: "searchbox", submit: "button",
	};
	const INLINE_TEXT = "a:not([href]), abbr, b, bdi, bdo, br, cite, code, del, em, font, i, ins, kbd, mark, q, s, samp, small, span, strong, sub, sup, time, u, var, wbr";

	const elements: FrameElement[] = [];
	const nodes: (Element | Window)[] = [];
	let truncated = false;

	const clip = (text: string) => {
		const line = text.replace(/\s+/g, " ").trim();
		return line.length > MAX_TEXT_LENGTH ? `${line.slice(0, MAX_TEXT_LENGTH - 1)}…` : line;
	};

	const contentOf = (element: Element): Node[] => {
		if (element.shadowRoot) return [...element.shadowRoot.childNodes];
		if (element.localName === "slot") {
			const assigned = (element as HTMLSlotElement).assignedNodes();
			if (assigned.length > 0) return assigned;
		}
		return [...element.childNodes];
	};

	const isElement = (node: Node): node is Element => node.nodeType === Node.ELEMENT_NODE;

	const isRendered = (element: Element) =>
		element.checkVisibility() || getComputedStyle(element).display === "contents";

	const isConcealed = (element: Element) =>
		element.getAttribute("aria-hidden") === "true" || !isRendered(element);

	const isVisible = (element: Element) => getComputedStyle(element).visibility === "visible";

	const isClickable = (element: Element) => {
		if (element.matches("[onclick], [tabindex]:not([tabindex^='-'])")) return true;
		const root = element.getRootNode();
		const parent = element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
		// Links and scripted click targets usually set this cursor. Descendants inherit it.
		return parent !== null && element !== document.body
			&& getComputedStyle(element).cursor === "pointer" && getComputedStyle(parent).cursor !== "pointer";
	};

	const isEditable = (element: Element) =>
		element.matches("[contenteditable]:not([contenteditable='false' i])");

	const isSecret = (element: Element) => {
		const hints = ["type", "autocomplete", "name", "id"].map((name) => element.getAttribute(name)).join(" ");
		return (element as HTMLInputElement).type === "password"
			|| /passw|pwd|one-time-code|cc-(number|csc)/i.test(hints)
			// Pages can mask an ordinary field with CSS.
			|| !["", "none"].includes(getComputedStyle(element).getPropertyValue("-webkit-text-security"));
	};

	/** The visible text, without the values of form controls. */
	const textOf = (node: Node): string => {
		if (node.nodeType === Node.TEXT_NODE) return (node as Text).data;
		if (!isElement(node) || isConcealed(node)) return "";
		if (node.matches("input, select, textarea") || isEditable(node)) return "";
		if (node.localName === "br") return " ";
		const label = node.getAttribute("aria-label") ?? (node.localName === "img" ? node.getAttribute("alt") : null);
		if (label?.trim()) return ` ${label} `;
		if (node.localName === "svg") return ` ${node.querySelector("title")?.textContent ?? ""} `;

		const visible = isVisible(node);
		const text = contentOf(node).map((child) => visible || isElement(child) ? textOf(child) : "").join("");
		return ["inline", "contents"].includes(getComputedStyle(node).display) ? text : ` ${text} `;
	};

	const roleOf = (element: Element) => {
		const role = element.getAttribute("role")?.trim().split(/\s+/)[0].toLowerCase();
		if (role && /^[a-z-]{1,30}$/.test(role) && !["none", "presentation", "generic"].includes(role)) return role;
		if (element.localName === "a" || element.localName === "area") {
			return element.hasAttribute("href") ? "link" : undefined;
		}
		if (element.localName === "input") {
			const { type } = element as HTMLInputElement;
			return type === "hidden" ? undefined : INPUT_ROLES[type] ?? "textbox";
		}
		if (element.localName === "select") {
			const { multiple, size } = element as HTMLSelectElement;
			return multiple || size > 1 ? "listbox" : "combobox";
		}
		return isEditable(element) ? "textbox" : TAG_ROLES[element.localName];
	};

	/** The name that the page author gave, separate from the content. */
	const labelOf = (element: Element) => {
		const root = element.getRootNode() as Document | ShadowRoot;
		const labelledBy = (element.getAttribute("aria-labelledby") ?? "").split(/\s+/)
			.map((id) => id && root.getElementById?.(id))
			// A label can be hidden and still give a name.
			.map((label) => label ? textOf(label).trim() || label.textContent : "")
			.join(" ");
		if (labelledBy.trim()) return clip(labelledBy);
		const ariaLabel = element.getAttribute("aria-label");
		if (ariaLabel?.trim()) return clip(ariaLabel);

		const { labels } = element as HTMLInputElement;
		if (labels?.length) {
			const text = clip([...labels].map(textOf).join(" "));
			if (text) return text;
		}
		if (element.localName === "input") {
			const { type, value, alt } = element as HTMLInputElement;
			if (type === "image") return clip(alt);
			if (["button", "submit", "reset"].includes(type)) return clip(value || (type === "button" ? "" : type));
		}
		if (element.localName === "img" || element.localName === "area") return clip(element.getAttribute("alt") ?? "");
		const caption = { fieldset: "legend", figure: "figcaption", svg: "title", table: "caption" }[element.localName];
		return clip((caption && element.querySelector(`:scope > ${caption}`)?.textContent) ?? "");
	};

	const hintOf = (element: Element) =>
		clip(element.getAttribute("title") || element.getAttribute("placeholder") || element.getAttribute("name") || "");

	const valueOf = (element: Element, role: string) => {
		if (element.localName === "select") {
			return clip([...(element as HTMLSelectElement).selectedOptions].map(({ label }) => label).join(", "));
		}
		if (role === "file") return clip([...(element as HTMLInputElement).files ?? []].map(({ name }) => name).join(", "));
		if (["input", "textarea"].includes(element.localName)) {
			return ROLES_NOT_NAMED_BY_CONTENT.has(role) ? clip((element as HTMLInputElement).value) : undefined;
		}
		if (["textbox", "searchbox", "combobox"].includes(role)) return clip(contentOf(element).map(textOf).join(""));
		const value = element.getAttribute("aria-valuetext") ?? element.getAttribute("aria-valuenow");
		if (value !== null) return clip(value);
		return ["progress", "meter"].includes(element.localName) && (element as HTMLProgressElement).position !== -1
			? String((element as HTMLProgressElement).value)
			: undefined;
	};

	const stateOf = (element: Element, role: string): ElementState => {
		const input = element as HTMLInputElement;
		const aria = (name: string) => element.getAttribute(`aria-${name}`);
		const ariaState = (name: string) => {
			const value = aria(name);
			return value === "true" ? true : value === "false" ? false : value === "mixed" ? "mixed" as const : undefined;
		};
		const state: ElementState = {};

		if (role === "heading") {
			state.level = Number(aria("level") ?? element.localName.match(/^h([1-6])$/)?.[1]) || undefined;
		}
		if (element.localName === "input" && role === "textbox" && input.type !== "text") state.type = input.type;
		if (ROLES_NOT_NAMED_BY_CONTENT.has(role) && isSecret(element)) {
			state.filled = Boolean(input.value ?? element.textContent);
		} else {
			state.value = valueOf(element, role) || undefined;
		}
		if (element.localName === "select") {
			const options = [...(element as HTMLSelectElement).options];
			state.options = options.slice(0, MAX_OPTIONS).map(({ label }) => clip(label));
			if (options.length > MAX_OPTIONS) state.options.push(`… ${options.length - MAX_OPTIONS} more`);
		}
		if (element.matches("input[type=checkbox], input[type=radio]")) {
			state.checked = input.indeterminate ? "mixed" : input.checked;
		} else {
			state.checked = ariaState("checked");
		}
		state.pressed = ariaState("pressed");
		state.selected = ariaState("selected");
		state.expanded = element.localName === "summary"
			? (element.parentElement as HTMLDetailsElement).open
			: ariaState("expanded");
		const current = aria("current");
		if (current && current !== "false") state.current = true;
		if (element.matches(":disabled") || ariaState("disabled")) state.disabled = true;
		if (element.matches(":required") || ariaState("required")) state.required = true;
		if (element.matches("input[readonly], textarea[readonly]") || ariaState("readonly")) state.readonly = true;
		if (element.matches(":user-invalid") || ariaState("invalid")) state.invalid = true;
		if (element.matches(":focus") && element !== document.body) state.focused = true;
		return state;
	};

	const add = (element: Element, role: string, name: string, state = stateOf(element, role)) => {
		if (elements.length === limit) {
			truncated = true;
			return;
		}
		elements.push({ role, name: name || undefined, state });
		nodes.push(element);
		if (role === "iframe") {
			const { contentWindow } = element as HTMLIFrameElement;
			if (contentWindow) nodes.push(contentWindow);
		}
	};

	const addHiddenFileInputs = (element: Element) => {
		// Styled upload buttons usually hide the input that receives the file.
		for (const input of [element, ...element.querySelectorAll("input")]) {
			if (input.matches("input[type=file]")) {
				add(input, "file", labelOf(input) || hintOf(input), { ...stateOf(input, "file"), hidden: true });
			}
		}
	};

	const isPlainText = (element: Element): boolean => [...element.children].every((child) =>
		child.matches(INLINE_TEXT) && !child.shadowRoot && !roleOf(child) && !isClickable(child) && isPlainText(child));

	const labelIsClickTarget = ({ control }: HTMLLabelElement) => {
		if (!control || (control as HTMLInputElement).type === "file") return true;
		const { width, height } = control.getBoundingClientRect();
		return width <= 1 || height <= 1 || !control.checkVisibility({ opacityProperty: true, visibilityProperty: true });
	};

	/** With contentIsNamed, an earlier element already shows the text, so only controls are added. */
	const walk = (element: Element, contentIsNamed: boolean) => {
		if (truncated) return;
		if (isConcealed(element)) {
			addHiddenFileInputs(element);
			return;
		}

		const visible = isVisible(element);
		const role = roleOf(element);
		if (!visible) {
			if (role === "file") addHiddenFileInputs(element);
		} else if (element.localName === "label" && !role) {
			if (!contentIsNamed && labelIsClickTarget(element as HTMLLabelElement)) add(element, "label", clip(textOf(element)));
			contentIsNamed = true;
		} else if (role && CONTROL_ROLES.has(role)) {
			const label = labelOf(element)
				|| (ROLES_NOT_NAMED_BY_CONTENT.has(role) ? "" : clip(contentOf(element).map(textOf).join("")));
			add(element, role, label || hintOf(element));
			if (element.matches("input, select, textarea")) return;
			contentIsNamed = true;
		} else if (role === "iframe") {
			add(element, role, labelOf(element) || hintOf(element));
			return;
		} else if (!role && isClickable(element)) {
			const text = labelOf(element) || clip(textOf(element));
			// A long text means a container, whose content is more useful separately.
			const isContainer = text.length === MAX_TEXT_LENGTH;
			add(element, "clickable", (isContainer ? "" : text) || hintOf(element));
			contentIsNamed ||= !isContainer;
		} else if (!contentIsNamed) {
			const label = role ? labelOf(element) : "";
			const ownText = contentOf(element).filter((node) => node.nodeType === Node.TEXT_NODE).map(textOf).join(" ");
			if (role === "heading") {
				add(element, role, label || clip(textOf(element)));
				contentIsNamed = true;
			} else {
				if (role && (label || ROLES_SHOWN_WITHOUT_NAME.has(role))) add(element, role, label);
				if (ownText.trim()) {
					contentIsNamed = !element.shadowRoot && isPlainText(element);
					add(element, label || !role ? "text" : role, clip(contentIsNamed ? textOf(element) : ownText));
				}
			}
		}

		for (const child of contentOf(element)) {
			if (isElement(child)) walk(child, contentIsNamed);
		}
	};

	walk(scope ?? document.body ?? document.documentElement, false);
	const snapshot: FrameSnapshot = { title: document.title, elements, truncated };
	return [JSON.stringify(snapshot), ...nodes];
}

export async function takeSnapshot(
	page: Page,
	targets: ElementTargets,
	{ scope, limit }: { scope: { frame: Frame; node: RemoteNode } | undefined; limit: number },
): Promise<Omit<PageSnapshot, "tab">> {
	const elements: SnapshotElement[] = [];
	let truncated = false;

	async function readFrame(frame: Frame, node: RemoteNode | null) {
		const { data, nodes } = await callIsolated(frame, describeFrame, node, limit - elements.length);
		return { snapshot: data as FrameSnapshot, nodes };
	}

	async function addElements(frame: Frame, { snapshot, nodes }: Awaited<ReturnType<typeof readFrame>>, parentRef?: string) {
		for (const { state, ...element } of snapshot.elements) {
			// The content of an earlier child frame can use up the limit.
			if (elements.length === limit) {
				truncated = true;
				return;
			}
			const ref = targets.refFor(page, frame, remoteNode(nodes.shift()!));
			const entry: SnapshotElement = { ref, ...element, ...state, frame: parentRef };
			elements.push(entry);

			if (nodes[0]?.type !== "window") continue;
			const child = childFrame(frame, nodes.shift()!);
			if (elements.length === limit) {
				truncated = true;
				continue;
			}
			// A frame that is loading or closing must not hide the rest of the page.
			const content = child && await withTimeout(readFrame(child, null), 5_000, "Reading a frame").catch((error) => {
				console.error(error);
			});
			if (content) await addElements(child, content, ref);
			else entry.unavailable = true;
		}
		truncated ||= snapshot.truncated;
	}

	const main = await readFrame(scope?.frame ?? page.mainFrame(), scope?.node ?? null);
	await addElements(scope?.frame ?? page.mainFrame(), main);
	return { url: page.url(), title: main.snapshot.title, elements, truncated };
}
