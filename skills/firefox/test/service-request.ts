import { FirefoxError, request } from "../lib/ipc.ts";
import type { ServiceKind, ServiceMethod } from "../lib/protocol.ts";

const [kind, method, params] = process.argv.slice(2);
try {
	const result = await request(kind as ServiceKind, method as ServiceMethod, JSON.parse(params), { timeoutMs: 30_000 });
	console.log(JSON.stringify({ result }));
} catch (error) {
	if (!(error instanceof FirefoxError)) throw error;
	console.log(JSON.stringify({ error: { name: error.name, message: error.message } }));
}
