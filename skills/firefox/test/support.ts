import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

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

/** Hides the user's cache, profiles and display from the script. */
export function runScript(cacheDir: string, script: string, ...args: string[]) {
	const { DISPLAY, WAYLAND_DISPLAY, ...inherited } = process.env;
	const env = {
		...inherited,
		...isolatedHomeEnv(homeDir(cacheDir)),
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

/** Returns a cache directory whose Firefox session stops when the test ends. */
export async function isolatedSession(t: TestContext) {
	const cacheDir = await mkdtemp(join(tmpdir(), "ff-"));
	await mkdir(homeDir(cacheDir));
	t.after(async () => {
		const { exitCode, stderr } = await runCli(cacheDir, "stop");
		// Keep the directory if Firefox can still be using it.
		if (exitCode !== 0) throw new Error(`Could not stop Firefox in ${cacheDir}: ${stderr}`);
		await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	return cacheDir;
}

/** Serves test/fixtures on a local port and returns the base URL. */
export async function serveFixtures(t: TestContext) {
	const server = createServer(async (request, response) => {
		const { pathname } = new URL(request.url!, "http://localhost");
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
