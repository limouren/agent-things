import { resolve } from "node:path";
import { type Command, InvalidArgumentError, Option } from "commander";
import { ensureFirefox, FirefoxError, FirefoxUnavailableError, request } from "./ipc.ts";
import { printResult } from "./output.ts";
import type { BrowsingMethods, CookieInfo, PageContent, TabInfo, TabTarget, Viewport } from "./protocol.ts";

async function browse<M extends keyof BrowsingMethods>(method: M, params: BrowsingMethods[M]["params"]) {
	try {
		return await request("interactive", method, params);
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
	const url = URL.parse(value);
	if (!url) throw new InvalidArgumentError("Use a complete URL, for example https://example.com.");
	// Check the parsed protocol, because the parser ignores letter case, outer spaces and inner line breaks.
	if (url.protocol === "javascript:") throw new InvalidArgumentError("javascript: URLs are not allowed.");
	return url.href;
}

function parsePositiveNumber(value: string) {
	const number = Number(value);
	if (!Number.isFinite(number) || number <= 0) throw new InvalidArgumentError("Use a positive number.");
	return number;
}

function parsePixels(value: string) {
	return Math.max(1, Math.round(parsePositiveNumber(value)));
}

function tabOption() {
	return new Option("--tab <id>", "use this tab instead of the selected tab");
}

function describeTab({ id, url, title, selected }: TabInfo) {
	return `${selected ? "*" : " "} ${id}  ${title || "(no title)"}  ${url}`;
}

function describeContent({ url, title, content }: PageContent) {
	return [`URL: ${url}`, ...(title ? [`Title: ${title}`] : []), "", content || "(no readable content)"].join("\n");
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
		.addOption(tabOption().conflicts("new"))
		.action(async (url: string, { new: newTab, tab }: TabTarget & { new?: boolean }) => printResult(
			await browse("open", { url, newTab, tab }),
			(opened) => `✓ Opened in ${opened.tab}: ${opened.url}`,
			program.opts(),
		));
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
	program
		.command("screenshot")
		.description("save a PNG of the visible part of the page and print its path")
		.option("--selector <css>", "capture the first element that matches")
		.addOption(new Option("--full-page", "capture the whole page").conflicts("selector"))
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
