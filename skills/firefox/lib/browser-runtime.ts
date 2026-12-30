import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import puppeteer, { type Browser } from "puppeteer-core";
import { findFirefoxLauncher } from "./firefox.ts";

/**
 * Firefox puts the focus in the address bar if it starts with its home page or "about:blank", and only the user can
 * move it to the page. The fragment prevents this.
 */
const START_URL = "about:blank#session";
const ENDPOINT_PATTERN = /^WebDriver BiDi listening on (ws:\/\/.*)$/;

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string) {
	let timer: NodeJS.Timeout;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
		}),
	]).finally(() => clearTimeout(timer));
}

function hasDisplay() {
	if (process.platform !== "linux") return true;
	return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

function bidiEndpoint(proc: ChildProcess) {
	return new Promise<string>((resolve, reject) => {
		function watch(stream: Readable | null) {
			if (!stream) return;
			createInterface(stream).on("line", (line) => {
				const endpoint = line.match(ENDPOINT_PATTERN)?.[1];
				if (endpoint) resolve(endpoint);
				else if (line.trim()) console.error(`[firefox] ${line}`);
			});
		}

		watch(proc.stdout);
		watch(proc.stderr);
		proc.once("error", reject);
		proc.once("exit", (code, signal) => {
			reject(new Error(`Firefox exited before startup (code ${code}, signal ${signal})`));
		});
	});
}

export async function launchFirefox(
	{ headless, profileDir, downloadDir }: { headless: boolean; profileDir: string; downloadDir?: string },
) {
	if (!headless && !hasDisplay()) {
		console.error("⚠ No DISPLAY or WAYLAND_DISPLAY; starting Firefox headless");
		headless = true;
	}

	const launcher = findFirefoxLauncher(headless, profileDir, downloadDir);
	const args = [
		...launcher.args,
		...(headless ? ["--headless"] : []),
		"--no-remote",
		"--remote-debugging-port=0",
		"--profile",
		profileDir,
		START_URL,
	];
	const proc = spawn(launcher.command, args, {
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});

	try {
		const endpoint = await withTimeout(bidiEndpoint(proc), 20_000, "Waiting for the Firefox BiDi endpoint");
		const browser = await withTimeout(
			puppeteer.connect({
				browserWSEndpoint: `${endpoint}/session`,
				protocol: "webDriverBiDi",
				defaultViewport: null,
			}),
			20_000,
			"Connecting to Firefox",
		);
		return { browser, proc, headless, sandboxed: launcher.sandboxed };
	} catch (error) {
		await stopFirefox({ proc });
		throw error;
	}
}

function hasExited(proc: ChildProcess) {
	return proc.exitCode !== null || proc.signalCode !== null;
}

async function exitsWithin(proc: ChildProcess, timeoutMs: number) {
	if (!hasExited(proc)) await Promise.race([once(proc, "exit"), sleep(timeoutMs)]);
	return hasExited(proc);
}

function signalFirefox(proc: ChildProcess, pid: number, signal: NodeJS.Signals) {
	if (process.platform === "win32") {
		proc.kill(signal);
		return;
	}
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

export async function stopFirefox({ browser, proc }: { browser?: Browser; proc?: ChildProcess }) {
	if (proc?.pid === undefined) return;

	if (browser && !hasExited(proc)) {
		try {
			await withTimeout(browser.close(), 3_000, "Closing Firefox");
			await exitsWithin(proc, 3_000);
		} catch (error) {
			// The signals below stop a Firefox that does not close on request.
			console.error(error);
		}
	}

	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		if (hasExited(proc)) return;
		signalFirefox(proc, proc.pid, signal);
		if (await exitsWithin(proc, 3_000)) return;
	}
	throw new Error(`Firefox (PID ${proc.pid}) did not exit`);
}
