export type ServiceKind = "interactive" | "content";

export type SessionProfile =
	| { type: "default" }
	| { type: "named"; name: string }
	| { type: "clean" };

export interface SessionOptions {
	profile: SessionProfile;
	downloadDir?: string;
}

export interface PingResult {
	kind: ServiceKind;
	/** Missing if an older version of this CLI started the service. */
	profile?: SessionProfile;
	pid: number;
	firefoxPid: number;
	headless: boolean;
	/** Missing if Firefox uses the download settings of the profile. */
	downloadDir?: string;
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

export interface DialogInfo {
	/** For example alert, confirm, prompt or beforeunload. */
	type: string;
	message: string;
	/** The initial text of a prompt. */
	defaultValue?: string;
}

export interface ActionResult {
	tab: string;
	/** Set if the page shows a dialog. The page does not continue until the dialog closes. */
	dialog?: DialogInfo;
}

export interface DownloadInfo {
	id: string;
	/** ISO 8601. */
	time: string;
	/** The name that Firefox suggested. The name in the path can differ. */
	filename: string;
	url: string;
	/** Firefox does not tell whether a failed download had an error or was canceled. */
	state: "in-progress" | "complete" | "failed";
	/** Set if the download is complete. */
	path?: string;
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

export type ConsoleLevel = "debug" | "info" | "warn" | "error";

export interface ConsoleEntry {
	/** ISO 8601. */
	time: string;
	level: ConsoleLevel;
	/** Exceptions are errors that the page did not catch, and errors that Firefox reports about the page. */
	type: "console" | "exception";
	text: string;
	stack: string[];
}

export interface NetworkRequest {
	id: string;
	/** ISO 8601. */
	time: string;
	method: string;
	url: string;
	/** A request that ends with an HTTP error is finished, not failed. */
	state: "pending" | "finished" | "failed";
	status?: number;
	/** The reason that Firefox gives for a failed request. */
	failure?: string;
	durationMs?: number;
}

export interface NetworkTimings {
	dnsMs?: number;
	/** Includes TLS. */
	connectMs?: number;
	waitMs?: number;
	downloadMs?: number;
}

export interface NetworkRequestDetails extends NetworkRequest {
	/** The ID of the request that redirected to this one. */
	redirectedFrom?: string;
	fromCache?: boolean;
	requestHeaders?: Record<string, string>;
	requestBody?: string;
	requestBodyEncoding?: "base64";
	responseBody?: string;
	responseBodyEncoding?: "base64";
	/** Response headers that do not contain credentials. */
	headers?: Record<string, string>;
	timings?: NetworkTimings;
}

export interface EventList<T> {
	/** Oldest first. */
	entries: T[];
	/** The number of older entries that match but exceed the limit. */
	omitted: number;
	/** The number of older events that are no longer kept. */
	discarded: number;
}

type ActionParams = TabTarget & { target: ElementTarget };

export interface BrowsingMethods {
	open: {
		params: TabTarget & { url: string; newTab?: boolean; wait?: "none" | "interactive" | "complete" };
		/** The download is set if the URL started one. The tab then keeps its page. */
		result: ActionResult & { url: string; download?: string; started?: boolean };
	};
	history: {
		params: TabTarget & { direction: "back" | "forward" };
		result: ActionResult & { url: string };
	};
	tabs: { params: Record<string, never>; result: TabInfo[] };
	selectTab: { params: { tab: string }; result: { tab: string; url: string } };
	closeTab: { params: { tab: string }; result: { tab: string } };
	read: { params: TabTarget; result: PageContent };
	screenshot: {
		params: TabTarget & { ref?: string; selector?: string; fullPage?: boolean; path?: string };
		result: { path: string };
	};
	snapshot: { params: TabTarget & { selector?: string; limit: number }; result: PageSnapshot };
	evaluate: {
		params: TabTarget & { fn: string; refs: string[]; sandbox?: string; timeoutMs: number };
		result: unknown;
	};
	/** The result is null if the user cancels. */
	pick: { params: TabTarget & { message: string; timeoutMs: number }; result: PickedElement[] | null };
	click: { params: ActionParams & { double?: boolean }; result: ActionResult };
	hover: { params: ActionParams; result: ActionResult };
	fill: { params: ActionParams & { text: string }; result: ActionResult };
	fillForm: {
		params: TabTarget & { fields: { target: ElementTarget; text: string }[] };
		result: ActionResult & { filled: number };
	};
	type: {
		params: TabTarget & { target?: ElementTarget; text: string; submitKey?: string };
		result: ActionResult;
	};
	/** Without a target, the focused element receives the key. */
	key: { params: TabTarget & { key: string; target?: ElementTarget }; result: ActionResult };
	drag: { params: ActionParams & { destination: ElementTarget }; result: ActionResult };
	upload: { params: ActionParams & { path: string }; result: ActionResult };
	wait: {
		params: TabTarget & { condition: WaitCondition; timeoutMs: number };
		result: { tab: string; url: string };
	};
	listConsole: {
		params: TabTarget & { level?: ConsoleLevel[]; limit: number };
		result: EventList<ConsoleEntry> & { tab: string };
	};
	clearConsole: { params: TabTarget; result: { tab: string } };
	listNetwork: {
		/** The status is a number such as "404", or a class such as "4xx". */
		params: TabTarget & { failed?: boolean; status?: string; method?: string; url?: string; limit: number };
		result: EventList<NetworkRequest> & { tab: string };
	};
	getRequest: {
		params: { id?: string; url?: string; full?: boolean };
		result: NetworkRequestDetails & { tab: string };
	};
	clearNetwork: { params: TabTarget; result: { tab: string } };
	listDialogs: { params: Record<string, never>; result: (DialogInfo & { tab: string })[] };
	/** The result has a dialog if the page opened another one. */
	answerDialog: { params: TabTarget & { accept: boolean; text?: string }; result: ActionResult };
	listDownloads: { params: { limit: number }; result: EventList<DownloadInfo> };
	/** The result has all downloads that no earlier call returned. */
	waitForDownloads: { params: { timeoutMs: number }; result: DownloadInfo[] };
	clearDownloads: { params: Record<string, never>; result: { cleared: true } };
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
