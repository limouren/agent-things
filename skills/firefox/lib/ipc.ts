import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_DIR } from "./cache.ts";
import type {
	PingResult,
	ServiceKind,
	ServiceMethod,
	ServiceMethods,
	ServiceRequest,
	ServiceResponse,
} from "./protocol.ts";

const RUNTIME_DIR = join(CACHE_DIR, "runtime");
const SERVICE_PATH = fileURLToPath(new URL("../firefox-service.js", import.meta.url));

function firefoxName(kind: ServiceKind) {
	return kind === "interactive" ? "Interactive Firefox" : "Headless Firefox";
}

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function serviceSocketPath(kind: ServiceKind) {
	if (process.platform === "win32") {
		return `\\\\.\\pipe\\chima-firefox-${kind}-${process.env.USERNAME || "user"}`;
	}
	return join(RUNTIME_DIR, `${kind}.sock`);
}

export async function prepareRuntimeDir() {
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

	constructor(kind: ServiceKind, cause: Error) {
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

async function firefoxIsReady(kind: ServiceKind) {
	try {
		await request(kind, "ping", {}, { timeoutMs: 500 });
		return true;
	} catch {
		return false;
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

export async function ensureFirefox(
	kind: ServiceKind,
	serviceArgs: string[] = [],
): Promise<PingResult & { started: boolean }> {
	if (await firefoxIsReady(kind)) {
		return { ...await request(kind, "ping", {}, { timeoutMs: 1_000 }), started: false };
	}

	const release = await acquireStartLock(kind);
	try {
		if (await firefoxIsReady(kind)) {
			return { ...await request(kind, "ping", {}, { timeoutMs: 1_000 }), started: false };
		}

		await prepareRuntimeDir();
		if (process.platform !== "win32") {
			try { await unlink(serviceSocketPath(kind)); } catch (error) {
				if (errorCode(error) !== "ENOENT") throw error;
			}
		}

		const logPath = join(RUNTIME_DIR, `${kind}.log`);
		const log = await open(logPath, "w");
		const child = spawn(process.execPath, [SERVICE_PATH, kind, ...serviceArgs], {
			detached: true,
			stdio: ["ignore", log.fd, log.fd],
		});
		child.unref();
		await log.close();

		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline) {
			if (await firefoxIsReady(kind)) {
				return { ...await request(kind, "ping", {}, { timeoutMs: 1_000 }), started: true };
			}
			if (child.exitCode !== null) {
				let detail;
				try {
					detail = (await readFile(logPath, "utf8"))
						.split("\n")
						.find((line) => line.startsWith("Error:"))
						?.replace(/^Error:\s*/, "");
				} catch {}
				throw new FirefoxError(detail || `${firefoxName(kind)} failed to start; see ${logPath}`);
			}
			await sleep(100);
		}
		throw new FirefoxError(`Timed out starting ${firefoxName(kind)}; see ${logPath}`);
	} finally {
		await release();
	}
}
