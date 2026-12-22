export type ServiceKind = "interactive" | "content";

export type SessionProfile =
	| { type: "default" }
	| { type: "named"; name: string }
	| { type: "clean" };

export interface PingResult {
	kind: ServiceKind;
	/** Missing if an older version of this CLI started the service. */
	profile?: SessionProfile;
	pid: number;
	firefoxPid: number;
	headless: boolean;
	activeRequests?: number;
}

export interface TabTarget {
	/** Defaults to the selected tab. */
	tab?: string;
}

export interface TabInfo {
	id: string;
	url: string;
	/** Null if the page does not answer, for example while it shows a dialog. */
	title: string | null;
	selected: boolean;
}

/** Selects one element. A reference comes from a snapshot or from pick. */
export type ElementTarget = { ref: string; selector?: undefined } | { ref?: undefined; selector: string };

/** Missing states do not apply to the element. */
export interface ElementState {
	level?: number;
	/** The input type, if the role does not show it. */
	type?: string;
	value?: string;
	/** Replaces the value of password fields and other secret fields. */
	filled?: boolean;
	options?: string[];
	checked?: boolean | "mixed";
	pressed?: boolean | "mixed";
	selected?: boolean | "mixed";
	expanded?: boolean | "mixed";
	current?: boolean;
	disabled?: boolean;
	required?: boolean;
	readonly?: boolean;
	invalid?: boolean;
	focused?: boolean;
	/** Set only for file controls. Other hidden elements are left out. */
	hidden?: boolean;
	/** Set if Firefox could not read the content of the frame. */
	unavailable?: boolean;
}

export interface SnapshotElement extends ElementState {
	ref: string;
	role: string;
	name?: string;
	/** The reference of the frame element that contains this element. */
	frame?: string;
}

export interface PageSnapshot {
	tab: string;
	url: string;
	title: string;
	elements: SnapshotElement[];
	truncated: boolean;
}

export interface PickedElement {
	ref: string;
	tag: string;
	id: string | null;
	class: string | null;
	text: string | null;
	html: string;
	parents: string;
}

export interface ActionResult {
	tab: string;
	/** Set if the action opened a dialog. The page does not continue until the dialog closes. */
	dialog?: { type: string; message: string };
}

/** Exactly one of text, selector and url is set. */
export interface WaitCondition {
	text?: string;
	selector?: string;
	/** A part of the URL. */
	url?: string;
	/** Waits until the text or element is not visible. */
	gone?: boolean;
}

export interface PageContent {
	url: string;
	title: string | null;
	content: string;
}

export interface Viewport {
	width: number;
	height: number;
	deviceScaleFactor?: number;
}

export interface CookieInfo {
	name: string;
	/** Present only on request, because cookie values are often credentials. */
	value?: string;
	domain: string;
	path: string;
	httpOnly: boolean;
	secure: boolean;
}

type ActionParams = TabTarget & { target: ElementTarget };

export interface BrowsingMethods {
	open: { params: TabTarget & { url: string; newTab?: boolean }; result: { tab: string; url: string } };
	tabs: { params: Record<string, never>; result: TabInfo[] };
	selectTab: { params: { tab: string }; result: { tab: string; url: string } };
	closeTab: { params: { tab: string }; result: { tab: string } };
	read: { params: TabTarget; result: PageContent };
	screenshot: {
		params: TabTarget & { ref?: string; selector?: string; fullPage?: boolean; path?: string };
		result: { path: string };
	};
	snapshot: { params: TabTarget & { selector?: string; limit: number }; result: PageSnapshot };
	/** The result is null if the user cancels. */
	pick: { params: TabTarget & { message: string; timeoutMs: number }; result: PickedElement[] | null };
	click: { params: ActionParams; result: ActionResult };
	hover: { params: ActionParams; result: ActionResult };
	fill: { params: ActionParams & { text: string }; result: ActionResult };
	type: { params: ActionParams & { text: string }; result: ActionResult };
	/** Without a target, the focused element receives the key. */
	key: { params: TabTarget & { key: string; target?: ElementTarget }; result: ActionResult };
	drag: { params: ActionParams & { destination: ElementTarget }; result: ActionResult };
	upload: { params: ActionParams & { path: string }; result: ActionResult };
	wait: {
		params: TabTarget & { condition: WaitCondition; timeoutMs: number };
		result: { tab: string; url: string };
	};
	viewport: { params: TabTarget & { viewport: Viewport | null }; result: Viewport | null };
	cookies: { params: TabTarget & { showValues?: boolean }; result: CookieInfo[] };
}

export interface ServiceMethods extends BrowsingMethods {
	extract: { params: { url: string }; result: PageContent };
	ping: { params: Record<string, never>; result: PingResult };
	stop: { params: Record<string, never>; result: { stopped: true } };
}

export type ServiceMethod = keyof ServiceMethods;

export interface ServiceRequest<M extends ServiceMethod = ServiceMethod> {
	id: string;
	method: M;
	params: ServiceMethods[M]["params"];
}

export type ServiceResponse<M extends ServiceMethod = ServiceMethod> =
	| { id: string; ok: true; result: ServiceMethods[M]["result"] }
	| { id?: string; ok: false; error?: { name?: string; message?: string } };
