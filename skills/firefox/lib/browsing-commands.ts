import { resolve } from "node:path";
import { Argument, type Command, InvalidArgumentError, Option } from "commander";
import { ensureFirefox, FirefoxError, FirefoxUnavailableError, request } from "./ipc.ts";
import { describeDialog, printResult } from "./output.ts";
import { parsePageUrl } from "./page-url.ts";
import { outputResult, withSaveOptions } from "./save-output.ts";
import type {
	BrowsingMethods,
	CookieInfo,
	PageContent,
	PageSnapshot,
	PickedElement,
	SnapshotElement,
	TabInfo,
	TabTarget,
	Viewport,
} from "./protocol.ts";

export async function browse<M extends keyof BrowsingMethods>(
	method: M,
	params: BrowsingMethods[M]["params"],
	options?: { timeoutMs: number },
) {
	try {
		return await request("interactive", method, params, options);
	} catch (error) {
		if (error instanceof FirefoxUnavailableError) {
			throw new FirefoxError("Firefox is not running. Run `firefox start` first.", { cause: error });
		}
		throw error;
	}
}

async function readUrl(url: string) {
	await ensureFirefox("content");
	return request("content", "extract", { url }, { timeoutMs: 300_000 });
}

function parseUrl(value: string) {
	try {
		return parsePageUrl(value);
	} catch (error) {
		if (error instanceof FirefoxError) throw new InvalidArgumentError(error.message);
		throw error;
	}
}

function parsePositiveNumber(value: string) {
	const number = Number(value);
	if (!Number.isFinite(number) || number <= 0) throw new InvalidArgumentError("Use a positive number.");
	return number;
}

export function parseCount(value: string) {
	const count = parsePositiveNumber(value);
	if (!Number.isInteger(count)) throw new InvalidArgumentError("Use a whole number.");
	return count;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

function parseScriptTimeoutMs(value: string) {
	const ms = Number(value);
	if (!value.trim() || !Number.isFinite(ms)) throw new InvalidArgumentError("Use a number of milliseconds.");
	if (ms > MAX_TIMER_MS) throw new InvalidArgumentError(`Node timers support at most ${MAX_TIMER_MS} ms.`);
	// MCP uses a Node timer (minimum 1 ms). Passing zero to Puppeteer would disable the timeout.
	return Math.max(1, ms);
}

/** Only pick and downloads wait have the CLI's one-day limit. */
export function parseLongTimeoutMs(value: string) {
	const ms = parseCount(value);
	if (ms > 86_400_000) throw new InvalidArgumentError("Use at most 86400000 ms.");
	return ms;
}

function parsePixels(value: string) {
	return Math.max(1, Math.round(parsePositiveNumber(value)));
}

function parseRef(value: string) {
	if (!/^e\d+$/.test(value)) throw new InvalidArgumentError("Use a reference from `firefox snapshot`, for example e12.");
	return value;
}

function refOption() {
	return new Option("--ref <id>", "use the element with this reference from snapshot or pick").argParser(parseRef);
}

export function tabOption() {
	return new Option("--tab <id>", "use this tab instead of the selected tab");
}

function describeOpened({ tab, url, dialog, download, started }: BrowsingMethods["open"]["result"]) {
	if (dialog) return `The page in ${tab} did not finish loading.\n${describeDialog(dialog)}`;
	if (download !== undefined) {
		return `✓ Started download ${download}. ${tab} still shows ${url}\nRun \`firefox downloads wait\` to get the file.`;
	}
	return `✓ ${started ? "Started navigation" : "Opened"} in ${tab}: ${url}`;
}

function describeTab({ id, url, title, selected }: TabInfo) {
	return `${selected ? "*" : " "} ${id}  ${title || "(no title)"}  ${url}`;
}

function describeContent({ url, title, content }: PageContent) {
	return [`URL: ${url}`, ...(title ? [`Title: ${title}`] : []), "", content || "(no readable content)"].join("\n");
}

function describeState([name, value]: [string, unknown]) {
	return value === true ? name : `${name}=${JSON.stringify(value)}`;
}

function describeElement({ ref, role, name, frame, ...state }: SnapshotElement) {
	return [ref, role, ...(name ? [JSON.stringify(name)] : []), ...Object.entries(state).map(describeState)].join(" ");
}

function describeSnapshot({ tab, url, title, elements, truncated }: PageSnapshot) {
	const depths = new Map<string, number>();
	const lines = elements.map((element) => {
		const depth = element.frame === undefined ? 0 : depths.get(element.frame)! + 1;
		depths.set(element.ref, depth);
		return `${"  ".repeat(depth)}${describeElement(element)}`;
	});
	return [
		`Tab: ${tab}`,
		`URL: ${url}`,
		...(title ? [`Title: ${title}`] : []),
		"",
		...(lines.length > 0 ? lines : ["(no visible elements)"]),
		...(truncated ? [`… Truncated after ${lines.length} elements. Use --selector to read one part, or increase --limit.`] : []),
	].join("\n");
}

function describePicked(elements: PickedElement[] | null) {
	if (!elements) return "(cancelled)";
	return elements
		.map((element) => Object.entries(element).map(([key, value]) => `${key}: ${value ?? "(none)"}`).join("\n"))
		.join("\n\n");
}

function describeViewport(viewport: Viewport | null) {
	if (!viewport) return "✓ Viewport reset";
	const { width, height, deviceScaleFactor } = viewport;
	return `✓ Viewport set to ${width}x${height}${deviceScaleFactor ? ` @ ${deviceScaleFactor}x` : ""}`;
}

function describeCookie({ name, value, domain, path, httpOnly, secure }: CookieInfo) {
	return [
		`${name}: ${value ?? "(redacted)"}`,
		`  domain: ${domain}`,
		`  path: ${path}`,
		`  httpOnly: ${httpOnly}`,
		`  secure: ${secure}`,
	].join("\n");
}

function addTabCommands(program: Command) {
	const tabs = program.command("tabs").description("list, select or close tabs");
	tabs
		.command("list", { isDefault: true })
		.description("list the open tabs and mark the selected tab with *")
		.action(async () => printResult(
			await browse("tabs", {}),
			(list) => list.map(describeTab).join("\n") || "(no tabs)",
			program.opts(),
		));
	tabs
		.command("select <id>")
		.description("select a tab for later commands and show it")
		.action(async (tab: string) => printResult(
			await browse("selectTab", { tab }),
			({ url }) => `✓ Selected ${tab}: ${url}`,
			program.opts(),
		));
	tabs
		.command("close <id>")
		.description("close a tab")
		.action(async (tab: string) => printResult(
			await browse("closeTab", { tab }),
			() => `✓ Closed ${tab}`,
			program.opts(),
		));
}

export function addBrowsingCommands(program: Command) {
	program.commandsGroup("Browsing:");
	program
		.command("open")
		.description("open a URL in the selected tab, or in a new tab if no tab is selected")
		.argument("<url>", "complete URL", parseUrl)
		.option("--new", "open and select a new tab")
		.addOption(new Option("--wait <state>", "return at navigation start, DOMContentLoaded or load")
			.choices(["none", "interactive", "complete"]).default("interactive"))
		.addOption(tabOption().conflicts("new"))
		.action(async (url: string, { new: newTab, tab, wait }: TabTarget & {
			new?: boolean; wait: BrowsingMethods["open"]["params"]["wait"];
		}) => printResult(
			await browse("open", { url, newTab, tab, wait }),
			describeOpened,
			program.opts(),
		));
	program
		.command("history")
		.description("go back or forward one step in the tab's history")
		.addArgument(new Argument("<direction>").choices(["back", "forward"]))
		.addOption(tabOption())
		.action(async (direction: "back" | "forward", { tab }: TabTarget) =>
			printResult(await browse("history", { tab, direction }), describeOpened, program.opts()));
	addTabCommands(program);
	program
		.command("read")
		.description("print the readable content of a page as Markdown")
		.argument("[url]", "load this URL in a separate headless Firefox; without it, read the current page as it is", parseUrl)
		.addOption(tabOption())
		.action(async (url: string | undefined, { tab }: TabTarget, command: Command) => {
			if (url !== undefined && tab !== undefined) command.error("error: --tab cannot be used with a URL");
			printResult(
				url === undefined ? await browse("read", { tab }) : await readUrl(url),
				describeContent,
				program.opts(),
			);
		});
	withSaveOptions(program.command("eval"))
		.description("run a JavaScript function in the tab, await its result and return JSON")
		.argument("<function>", "for example '() => document.title' or '(el) => el.innerText'")
		.option("--ref <id>", "pass a snapshot element as an argument; repeat for elements in the same frame",
			(value, refs: string[]) => [...refs, parseRef(value)], [])
		.option("--sandbox <name>", "use a named isolated realm instead of the page realm")
		.option("--timeout <ms>", "milliseconds to wait for the result", parseScriptTimeoutMs, 5_000)
		.addOption(tabOption())
		.action(async (fn: string, { tab, ref, timeout, sandbox }: TabTarget & {
			ref: string[]; timeout: number; sandbox?: string;
		}, command: Command) => {
			const result = await browse("evaluate", { fn, refs: ref, timeoutMs: timeout, sandbox, tab },
				{ timeoutMs: Math.min(MAX_TIMER_MS, timeout + 120_000) });
			await outputResult(command, result, (value) => JSON.stringify(value, null, 2), "eval");
		});
	program
		.command("snapshot")
		.description("list the visible elements of a page with references for other commands")
		.option("--selector <css>", "list only the first element that matches and its content")
		.option("--limit <count>", "maximum number of elements", parseCount, 200)
		.addOption(tabOption())
		.action(async (options: BrowsingMethods["snapshot"]["params"]) => printResult(
			await browse("snapshot", options),
			describeSnapshot,
			program.opts(),
		));
	program
		.command("pick")
		.description("ask the user to click elements in the visible Firefox, and print their references")
		.argument("<message>", "what the user must pick")
		.option("--timeout <ms>", "how long to wait for the user in milliseconds", parseLongTimeoutMs, 300_000)
		.addOption(tabOption())
		.action(async (message: string, { tab, timeout: timeoutMs }: TabTarget & { timeout: number }) => {
			// The service reports its own timeout. The margin covers commands that run before this one.
			const picked = await browse("pick", { tab, message, timeoutMs }, { timeoutMs: timeoutMs + 120_000 });
			printResult(picked, describePicked, program.opts());
		});
	program
		.command("screenshot")
		.description("save a PNG of the visible part of the page and print its path")
		.addOption(refOption().conflicts("selector"))
		.option("--selector <css>", "capture the first element that matches")
		.addOption(new Option("--full-page", "capture the whole page").conflicts(["ref", "selector"]))
		.option("--path <file>", "save to this file instead of the temporary directory")
		.addOption(tabOption())
		.action(async ({ path, ...options }: BrowsingMethods["screenshot"]["params"]) => printResult(
			// The service writes the file, and its working directory differs from the caller's.
			await browse("screenshot", { ...options, path: path === undefined ? undefined : resolve(path) }),
			(screenshot) => screenshot.path,
			program.opts(),
		));
	program
		.command("viewport")
		.description("set the layout size of a tab until you reset it")
		.option("--width <px>", "layout width in CSS pixels", parsePixels)
		.option("--height <px>", "layout height in CSS pixels", parsePixels)
		.option("--dpr <ratio>", "device pixel ratio", parsePositiveNumber)
		.addOption(new Option("--reset", "restore the window size").conflicts(["width", "height", "dpr"]))
		.addOption(tabOption())
		.action(async (
			{ width, height, dpr, reset, tab }: TabTarget & { width?: number; height?: number; dpr?: number; reset?: boolean },
			command: Command,
		) => {
			let viewport: Viewport | null = null;
			if (!reset) {
				if (!width || !height) command.error("error: use --width and --height, or --reset");
				viewport = { width, height, deviceScaleFactor: dpr };
			}
			printResult(await browse("viewport", { tab, viewport }), describeViewport, program.opts());
		});
	program
		.command("cookies")
		.description("list the cookies of the current page without their values")
		.option("--show-values", "include the values, which can be credentials")
		.addOption(tabOption())
		.action(async (options: BrowsingMethods["cookies"]["params"]) => printResult(
			await browse("cookies", options),
			(cookies) => cookies.map(describeCookie).join("\n\n") || "(no cookies)",
			program.opts(),
		));
}
