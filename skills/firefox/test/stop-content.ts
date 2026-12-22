import { FirefoxUnavailableError, request } from "../lib/ipc.ts";

// The CLI has no command for this, because the content service normally stops when it is idle.
try {
	await request("content", "stop", {}, { timeoutMs: 30_000 });
} catch (error) {
	if (!(error instanceof FirefoxUnavailableError)) throw error;
}
