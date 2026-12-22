import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CACHE_DIR } from "./cache.ts";
import type {
	PingResult,
	ServiceKind,
	ServiceMethod,
	ServiceMethods,
	ServiceRequest,
	ServiceResponse,
	SessionOptions,
} from "./protocol.ts";

const RUNTIME_DIR = join(CACHE_DIR, "runtime");
const SERVICE_PATH = fileURLToPath(new URL("./service.ts", import.meta.url));

function firefoxName(kind: ServiceKind) {
	return kind === "interactive" ? "Interactive Firefox" : "Headless Firefox";
}

export function serviceSocketPath(kind: ServiceKind) {
	if (process.platform === "win32") {
		// Pipe names are global, so the name must identify the cache directory.
		const cacheId = createHash("sha256").update(CACHE_DIR).digest("hex").slice(0, 16);
		return `\\\\.\\pipe\\chima-firefox-${kind}-${cacheId}`;
	}
	return join(RUNTIME_DIR, `${kind}.sock`);
}

async function prepareRuntimeDir() {
	await mkdir(RUNTIME_DIR, { recursive: true, mode: 0o700 });
}

function errorCode(error: unknown) {
	return (error as NodeJS.ErrnoException).code;
}

/** An expected failure that commands report without a stack trace. */
export class FirefoxError extends Error {
	override name = "FirefoxError";
}

export class FirefoxUnavailableError extends FirefoxError {
	override name = "FirefoxUnavailableError";

	constructor(kind: ServiceKind, cause?: Error) {
		super(`${firefoxName(kind)} is unavailable`, { cause });
	}
}

function connectionError(kind: ServiceKind, error: Error) {
	const code = errorCode(error);
	if (code === "ENOENT" || code === "ECONNREFUSED") return new FirefoxUnavailableError(kind, error);
	return new FirefoxError(`Could not communicate with ${firefoxName(kind)}: ${error.message}`, { cause: error });
}

export function request<M extends ServiceMethod>(
	kind: ServiceKind,
	method: M,
	params: ServiceMethods[M]["params"],
	{ timeoutMs = 120_000 }: { timeoutMs?: number } = {},
): Promise<ServiceMethods[M]["result"]> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(serviceSocketPath(kind));
		let buffer = "";
		let settled = false;
		let timer: NodeJS.Timeout | undefined;

		function settle(complete: () => void) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			complete();
		}

		function fail(error: FirefoxError) {
			settle(() => reject(error));
		}

		if (timeoutMs > 0) {
			timer = setTimeout(
				() => fail(new FirefoxError(`${method} timed out after ${timeoutMs}ms`)),
				timeoutMs,
			);
		}

		socket.setEncoding("utf8");
		socket.once("connect", () => {
			const message: ServiceRequest<M> = { id: randomUUID(), method, params };
			socket.write(`${JSON.stringify(message)}\n`);
		});
		socket.on("data", (chunk) => {
			buffer += chunk;
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;

			let response: ServiceResponse<M>;
			try {
				response = JSON.parse(buffer.slice(0, newline));
			} catch (error) {
				fail(new FirefoxError(`Invalid response from Firefox: ${(error as SyntaxError).message}`));
				return;
			}
			if (response.ok) {
				const { result } = response;
				settle(() => resolve(result));
			} else if (response.error?.name === "FirefoxUnavailableError") {
				fail(new FirefoxUnavailableError(kind));
			} else {
				const error = new FirefoxError(response.error?.message || "Firefox request failed");
				error.name = response.error?.name || "Error";
				fail(error);
			}
		});
		socket.once("error", (error) => fail(connectionError(kind, error)));
		socket.once("end", () => {
			fail(new FirefoxError(`${firefoxName(kind)} stopped unexpectedly`));
		});
	});
}

/** Returns undefined only if no service is running. A service that does not respond correctly is an error. */
export async function pingFirefox(kind: ServiceKind) {
	try {
		// A service that is stopping replies after its cleanup, which can take several seconds.
		return await request(kind, "ping", {}, { timeoutMs: 20_000 });
	} catch (error) {
		if (error instanceof FirefoxUnavailableError) return undefined;
		throw error;
	}
}

function processIsRunning(pid: number) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

export async function waitForExit(pid: number, timeoutMs: number) {
	const deadline = Date.now() + timeoutMs;
	while (processIsRunning(pid)) {
		if (Date.now() >= deadline) {
			throw new FirefoxError(`Firefox service (PID ${pid}) did not exit within ${timeoutMs}ms`);
		}
		await sleep(100);
	}
}

async function acquireStartLock(kind: ServiceKind, timeoutMs = 60_000) {
	await prepareRuntimeDir();
	const lockDir = join(RUNTIME_DIR, `${kind}.start.lock`);
	const ownerPath = join(lockDir, "owner.json");
	const token = randomUUID();
	const startedAt = Date.now();

	while (true) {
		try {
			await mkdir(lockDir);
			await writeFile(ownerPath, JSON.stringify({ pid: process.pid, token }));
			return async () => {
				try {
					const owner = JSON.parse(await readFile(ownerPath, "utf8"));
					if (owner.token === token) await rm(lockDir, { recursive: true, force: true });
				} catch {}
			};
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
		}

		try {
			const owner = JSON.parse(await readFile(ownerPath, "utf8"));
			if (!processIsRunning(owner.pid)) {
				await rm(lockDir, { recursive: true, force: true });
				continue;
			}
		} catch {
			try {
				const lockStat = await stat(lockDir);
				if (Date.now() - lockStat.mtimeMs > 1_000) {
					await rm(lockDir, { recursive: true, force: true });
					continue;
				}
			} catch {}
		}

		if (Date.now() - startedAt >= timeoutMs) {
			throw new FirefoxError(`Timed out while starting ${firefoxName(kind)}`);
		}
		await sleep(100);
	}
}

async function startupFailure(kind: ServiceKind, logPath: string) {
	const log = await readFile(logPath, "utf8");
	const detail = log.match(/^\w*Error(?: \[\w+\])?: (.+)/m)?.[1];
	return new FirefoxError(detail || `${firefoxName(kind)} failed to start; see ${logPath}`);
}

async function startService(kind: ServiceKind, options: SessionOptions) {
	if (process.platform !== "win32") await rm(serviceSocketPath(kind), { force: true });

	const logPath = join(RUNTIME_DIR, `${kind}.log`);
	const log = await open(logPath, "w", 0o600);
	const child = spawn(process.execPath, [SERVICE_PATH, kind, JSON.stringify(options)], {
		detached: true,
		stdio: ["ignore", log.fd, log.fd],
	});
	child.unref();
	await log.close();

	// The service limits its own startup time and removes the private profile before it exits.
	while (child.exitCode === null && child.signalCode === null) {
		const running = await pingFirefox(kind);
		if (running) return running;
		await sleep(100);
	}
	throw await startupFailure(kind, logPath);
}

export async function ensureFirefox(
	kind: ServiceKind,
	options: SessionOptions = { profile: { type: "clean" } },
): Promise<PingResult & { started: boolean }> {
	const running = await pingFirefox(kind);
	if (running) return { ...running, started: false };

	const release = await acquireStartLock(kind);
	try {
		const startedByOther = await pingFirefox(kind);
		if (startedByOther) return { ...startedByOther, started: false };
		return { ...await startService(kind, options), started: true };
	} finally {
		await release();
	}
}
