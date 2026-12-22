export type ServiceKind = "interactive" | "content";

export interface PingResult {
	kind: ServiceKind;
	pid: number;
	firefoxPid: number;
	headless: boolean;
	activeRequests?: number;
}

export interface ServiceMethods {
	ping: { params: Record<string, never>; result: PingResult };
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
