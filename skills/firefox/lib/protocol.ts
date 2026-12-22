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

export interface BrowsingMethods {
	open: { params: TabTarget & { url: string; newTab?: boolean }; result: { tab: string; url: string } };
	tabs: { params: Record<string, never>; result: TabInfo[] };
	selectTab: { params: { tab: string }; result: { tab: string; url: string } };
	closeTab: { params: { tab: string }; result: { tab: string } };
	read: { params: TabTarget; result: PageContent };
	screenshot: {
		params: TabTarget & { selector?: string; fullPage?: boolean; path?: string };
		result: { path: string };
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
