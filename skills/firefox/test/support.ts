import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { launchFirefox, stopFirefox } from "../lib/browser-runtime.ts";
import { prepareProfile } from "../lib/firefox.ts";
import type { ServiceKind } from "../lib/protocol.ts";

const SKILL_DIR = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES_DIR = fileURLToPath(new URL("fixtures", import.meta.url));

/** The short path keeps the Unix socket path below its length limit. */
export async function isolatedCache(t: TestContext) {
	const cacheDir = await mkdtemp(join(tmpdir(), "ff-"));
	t.after(() => rm(cacheDir, { recursive: true, force: true }));
	return cacheDir;
}

export function homeDir(cacheDir: string) {
	return join(cacheDir, "home");
}

/** Environment variables that locate Firefox profiles on each platform. */
export function isolatedHomeEnv(home: string) {
	return {
		HOME: home,
		USERPROFILE: home,
		APPDATA: join(home, "AppData", "Roaming"),
		XDG_CONFIG_HOME: join(home, ".config"),
	};
}

/** Hides the user's cache, profiles, temporary files and display from the script. */
export function runScript(cacheDir: string, script: string, ...args: string[]) {
	const { DISPLAY, WAYLAND_DISPLAY, ...inherited } = process.env;
	const env = {
		...inherited,
		...isolatedHomeEnv(homeDir(cacheDir)),
		TMPDIR: cacheDir,
		TMP: cacheDir,
		TEMP: cacheDir,
		FIREFOX_SKILL_CACHE: cacheDir,
		FIREFOX_CONTENT_IDLE_MS: "2000",
	};
	return new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve) => {
		const child = execFile(
			process.execPath,
			[join(SKILL_DIR, script), ...args],
			{ env, timeout: 60_000 },
			(_error, stdout, stderr) => resolve({ exitCode: child.exitCode, stdout, stderr }),
		);
	});
}

export function runCli(cacheDir: string, ...args: string[]) {
	return runScript(cacheDir, "firefox", ...args);
}

/** Sends a request to a running service without the checks of the CLI. */
export async function serviceRequest(cacheDir: string, kind: ServiceKind, method: string, params: object) {
	const { stdout, stderr } = await runScript(
		cacheDir, "test/service-request.ts", kind, method, JSON.stringify(params),
	);
	if (!stdout) throw new Error(`The ${kind} request ${method} failed: ${stderr}`);
	return JSON.parse(stdout) as { result?: unknown; error?: { name: string; message: string } };
}

/** Returns a cache directory whose interactive and content Firefox stop when the test ends. */
export async function isolatedSession(t: TestContext) {
	const cacheDir = await mkdtemp(join(tmpdir(), "ff-"));
	await mkdir(homeDir(cacheDir));
	t.after(async () => {
		const [interactive, content] = await Promise.all([
			runCli(cacheDir, "stop"),
			serviceRequest(cacheDir, "content", "stop", {}),
		]);
		const contentStopped = !content.error || content.error.name === "FirefoxUnavailableError";
		// Keep the directory if Firefox can still be using it. A service deletes its profile when it stops.
		const profiles = (await readdir(cacheDir)).filter((name) => name.endsWith("-profile"));
		if (profiles.length > 0 || interactive.exitCode !== 0 || !contentStopped) {
			throw new Error(`Could not stop Firefox in ${cacheDir}: ${interactive.stderr}${content.error?.message ?? ""}`);
		}
		await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	return cacheDir;
}

/** Serves test/fixtures, /redirect, /disconnect and /download on a local port and returns the base URL. */
export async function serveFixtures(t: TestContext) {
	const server = createServer(async (request, response) => {
		const { pathname } = new URL(request.url!, "http://localhost");
		if (pathname === "/payload") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ token: "hidden", text: "x".repeat(60_000) }));
			return;
		}
		if (pathname === "/binary") {
			response.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from([0, 255, 1]));
			return;
		}
		if (pathname === "/disconnect") {
			request.socket.destroy();
			return;
		}
		if (pathname === "/redirect") {
			response.writeHead(302, { location: "/page.html?token=secret-value", "set-cookie": "id=secret-value" }).end();
			return;
		}
		if (pathname.startsWith("/download/")) {
			const name = basename(pathname);
			const content = ["first ", "second"];
			response.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-disposition": `attachment; filename="${name}"`,
				"content-length": content.join("").length,
			});
			response.write(content[0]);
			if (name !== "report.txt") await sleep(4_000);
			if (name === "broken.txt") response.destroy();
			else response.end(content[1]);
			return;
		}
		try {
			const body = await readFile(join(FIXTURES_DIR, pathname));
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
		} catch {
			response.writeHead(404).end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Starts a clean session, serves the fixtures, and returns a function that runs a command and parses its JSON. */
export async function startBrowsing(t: TestContext) {
	const cacheDir = await isolatedSession(t);
	const json = async (...args: string[]) => {
		const { exitCode, stdout, stderr } = await runCli(cacheDir, ...args, "--json");
		assert.equal(exitCode, 0, stderr);
		return JSON.parse(stdout);
	};
	// Without this directory, Firefox could save files in the user's own directory for downloads.
	const downloadDir = join(cacheDir, "downloads");
	await json("start", "--no-profile", "--download-dir", downloadDir);
	return { cacheDir, downloadDir, json, baseUrl: await serveFixtures(t) };
}

/** Opens a page in a separate headless Firefox, for tests of code that the service normally calls. */
export async function openTestPage(t: TestContext) {
	const profileDir = await mkdtemp(join(tmpdir(), "ff-"));
	await prepareProfile(profileDir, { type: "clean" });
	const { browser, proc } = await launchFirefox({ headless: true, profileDir });
	t.after(async () => {
		await stopFirefox({ browser, proc });
		await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	return browser.newPage();
}
