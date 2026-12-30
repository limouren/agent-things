import type { ChildProcess } from "node:child_process";
import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { Browser } from "puppeteer-core";
import { launchFirefox, stopFirefox, withTimeout } from "./browser-runtime.ts";
import { BrowsingSession } from "./browsing.ts";
import { privateProfileDir } from "./cache.ts";
import { loadAndExtractContent } from "./content.ts";
import { Diagnostics } from "./diagnostics.ts";
import { Dialogs } from "./dialogs.ts";
import { Downloads } from "./downloads.ts";
import { prepareProfile, requireLastingDownloadDir } from "./firefox.ts";
import { FirefoxError, FirefoxUnavailableError, serviceSocketPath } from "./ipc.ts";
import type { BrowsingMethods, PingResult, ServiceKind, SessionOptions } from "./protocol.ts";

function positiveInteger(value: string | undefined, fallback: number) {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function serialize(value: unknown) {
	return JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item);
}

class Semaphore {
	#available: number;
	#waiting: (() => void)[] = [];

	constructor(limit: number) {
		this.#available = limit;
	}

	async acquire() {
		if (this.#available > 0) {
			this.#available -= 1;
			return;
		}
		await new Promise<void>((resolve) => this.#waiting.push(resolve));
	}

	release() {
		const next = this.#waiting.shift();
		if (next) next();
		else this.#available += 1;
	}
}

// The kind becomes part of a path that is deleted recursively.
function parseKind(value: string | undefined): ServiceKind {
	if (value === "interactive" || value === "content") return value;
	console.error("This is an internal Firefox service.");
	process.exit(1);
}

function idleTimeoutMs(kind: ServiceKind) {
	if (kind === "content") return positiveInteger(process.env.FIREFOX_CONTENT_IDLE_MS, 60_000);
	const value = process.env.FIREFOX_INTERACTIVE_IDLE_MS;
	if (value === "0") return 0;
	// Node treats a delay above the signed 32-bit limit as one millisecond.
	return Math.min(positiveInteger(value, 30 * 60_000), 2 ** 31 - 1);
}

const kind = parseKind(process.argv[2]);
const { profile, downloadDir }: SessionOptions = JSON.parse(process.argv[3]);
const idleMs = idleTimeoutMs(kind);
const contentConcurrency = positiveInteger(process.env.FIREFOX_CONTENT_CONCURRENCY, 4);
const contentTimeoutMs = positiveInteger(process.env.FIREFOX_CONTENT_TIMEOUT_MS, 60_000);
const maskWebDriver = process.env.FIREFOX_MASK_WEBDRIVER === "1";
const socketPath = serviceSocketPath(kind);
const profileDir = privateProfileDir(kind);
// This check comes before the startup, because the cleanup after a failed startup deletes the profile directory.
if (downloadDir !== undefined) requireLastingDownloadDir(downloadDir);

let browser: Browser;
let browsing: BrowsingSession;
let firefoxProc: ChildProcess;
let headless: boolean;
let server: Server | undefined;
let stopping: Promise<void> | undefined;
let idleTimer: NodeJS.Timeout | undefined;
let activeRequests = 0;
let downloads: Downloads | undefined;
let interactiveQueue: Promise<unknown> = Promise.resolve();
/** These methods must work while another command waits, for example for the user or for a page that shows a dialog. */
const CONCURRENT_METHODS = new Set<keyof BrowsingMethods>([
	"listDialogs",
	"answerDialog",
	"listDownloads",
	"waitForDownloads",
	"clearDownloads",
]);
const contentSlots = new Semaphore(contentConcurrency);

function logError(error: unknown) {
	console.error(error instanceof Error ? error.stack : error);
}

async function closeSession() {
	// Firefox can still be starting. The startup handler reports a startup error.
	await startup.catch(() => {});
	clearTimeout(idleTimer);
	await stopFirefox({ browser, proc: firefoxProc });
	// Firefox child processes can write for a moment after the main process exits.
	await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function shutdown(exitCode = 0) {
	if (!stopping) {
		// The socket stays open until cleanup ends, so that a new session cannot start too early.
		stopping = closeSession()
			.catch((error) => {
				logError(error);
				exitCode = 1;
				throw error;
			})
			.finally(() => {
				if (!server?.listening) process.exit(exitCode);
				// Open connections still need their replies, but a silent client must not block the exit.
				server.close(() => process.exit(exitCode));
				setTimeout(() => process.exit(exitCode), 1_000);
			});
		stopping.catch(() => {});
	}
	return stopping;
}

function scheduleIdleShutdown() {
	clearTimeout(idleTimer);
	if (!headless || !idleMs || stopping || activeRequests > 0 || downloads?.hasInProgress()) return;
	idleTimer = setTimeout(() => shutdown(), idleMs);
}

async function handleContentRequest(params: { url: string }) {
	await contentSlots.acquire();
	let context;
	try {
		context = await browser.createBrowserContext();
		const page = await context.newPage();
		return await withTimeout(
			loadAndExtractContent(page, params.url),
			contentTimeoutMs,
			"Content extraction",
		);
	} finally {
		try { await context?.close(); } catch {}
		contentSlots.release();
	}
}

function ping(): PingResult {
	return {
		kind,
		profile,
		pid: process.pid,
		firefoxPid: firefoxProc.pid!,
		headless,
		downloadDir,
		activeRequests: kind === "content" ? activeRequests : undefined,
	};
}

// The parameters are JSON from the socket. The CLI sends the type that belongs to the method.
async function dispatch(method: string, params: any, clientSignal: AbortSignal): Promise<unknown> {
	if (method === "stop") {
		await shutdown();
		return { stopped: true };
	}
	if (stopping) {
		await stopping;
		throw new FirefoxUnavailableError(kind);
	}
	if (method === "ping") return ping();

	// Count queued commands too. A concurrent command can finish while another is still waiting.
	activeRequests += 1;
	clearTimeout(idleTimer);
	try {
		return await runCommand(method, params, clientSignal);
	} finally {
		activeRequests -= 1;
		scheduleIdleShutdown();
	}
}

async function runCommand(method: string, params: any, clientSignal: AbortSignal): Promise<unknown> {
	if (kind === "content") {
		if (method !== "extract") throw new Error(`Unknown content method: ${method}`);
		return handleContentRequest(params);
	}

	if (method === "pick" && headless) {
		throw new FirefoxError("pick needs a visible Firefox, but this session is headless. Run `firefox snapshot` instead.");
	}

	if (!browsing.handles(method)) throw new Error(`Unknown interactive method: ${method}`);
	if (CONCURRENT_METHODS.has(method)) return browsing[method](params, clientSignal);
	const job = interactiveQueue.then((): Promise<unknown> => {
		clientSignal.throwIfAborted();
		return browsing[method](params, clientSignal);
	});
	interactiveQueue = job.catch(() => {});
	return job;
}

function handleConnection(socket: Socket) {
	const client = new AbortController();
	let buffer = "";
	socket.setEncoding("utf8");
	socket.once("close", () => client.abort());
	socket.on("error", (error) => console.error(error.message));
	socket.on("data", (chunk) => {
		buffer += chunk;
		const newline = buffer.indexOf("\n");
		if (newline === -1) return;
		socket.removeAllListeners("data");

		let request: { id: string; method: string; params?: unknown };
		try {
			request = JSON.parse(buffer.slice(0, newline));
		} catch (error) {
			const { name, message } = error as SyntaxError;
			socket.end(`${serialize({ ok: false, error: { name, message } })}\n`);
			return;
		}

		dispatch(request.method, request.params || {}, client.signal)
			.then((result) => socket.end(`${serialize({ id: request.id, ok: true, result })}\n`))
			.catch((error) => {
				logError(error);
				socket.end(`${serialize({
					id: request.id,
					ok: false,
					// Firefox adds its internal stack trace to protocol errors. The log keeps it.
					error: { name: error.name, message: error.message.replace(/ RemoteError@chrome:[\s\S]*/, "") },
				})}\n`);
			});
	});
}

async function start() {
	if (downloadDir !== undefined) await mkdir(downloadDir, { recursive: true });
	await prepareProfile(profileDir, profile);
	const firefox = await launchFirefox({ headless: kind === "content", profileDir, downloadDir });
	({ browser, proc: firefoxProc, headless } = firefox);
	if (kind === "interactive") {
		const watchers = {
			diagnostics: await Diagnostics.attach(browser),
			dialogs: await Dialogs.attach(browser),
			downloads: await Downloads.attach(browser, downloadDir),
		};
		downloads = watchers.downloads;
		browsing = new BrowsingSession(browser, watchers, {
			maskWebDriver,
			uploadDir: firefox.sandboxed ? join(profileDir, "uploads") : undefined,
		});
	}
	firefoxProc.once("exit", () => shutdown());

	const listener = createServer(handleConnection);
	await new Promise<void>((resolve, reject) => {
		listener.once("error", reject);
		listener.listen(socketPath, resolve);
	});
	server = listener;
	server.on("error", fail);
	if (process.platform !== "win32") await chmod(socketPath, 0o600);
	downloads?.onChange(scheduleIdleShutdown);
	scheduleIdleShutdown();
}

function fail(error: unknown) {
	logError(error);
	shutdown(1);
}

process.on("SIGINT", () => shutdown());
process.on("SIGTERM", () => shutdown());
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);

const startup = start();
startup.catch(fail);
