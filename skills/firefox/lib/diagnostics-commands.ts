import { type Command, InvalidArgumentError, Option } from "commander";
import { browse, parseCount, tabOption } from "./browsing-commands.ts";
import { outputResult, withSaveOptions, type SaveOptions } from "./save-output.ts";
import { printResult } from "./output.ts";
import type {
	BrowsingMethods,
	ConsoleEntry,
	EventList,
	NetworkRequest,
	NetworkRequestDetails,
	TabTarget,
} from "./protocol.ts";

const DEFAULT_LIMIT = 50;

function parseStatus(value: string) {
	if (!/^[1-5](\d\d|xx)$/i.test(value)) throw new InvalidArgumentError("Use a status such as 404 or 4xx.");
	return value;
}

function parseRequestId(value: string) {
	if (!/^r\d+$/.test(value)) throw new InvalidArgumentError("Use an ID from `firefox network`, for example r12.");
	return value;
}

export function limitOption() {
	return new Option("--limit <count>", "maximum number of entries; the newest are kept")
		.argParser(parseCount)
		.default(DEFAULT_LIMIT);
}

export function timeOfDay(time: string) {
	return time.slice(time.indexOf("T") + 1);
}

function describeConsoleEntry({ time, level, type, text, stack }: ConsoleEntry) {
	const shownStack = level === "error" ? stack : stack.slice(0, 1);
	return [
		`${timeOfDay(time)} ${level}${type === "exception" ? " (page error)" : ""}: ${text}`,
		...shownStack.map((location) => `    at ${location}`),
	].join("\n");
}

function describeRequest({ id, time, method, url, state, status, failure, durationMs }: NetworkRequest) {
	return [
		id,
		timeOfDay(time),
		method,
		...(status === undefined ? [] : [status]),
		...(state === "finished" ? [] : [state]),
		...(failure === undefined ? [] : [failure]),
		...(durationMs === undefined ? [] : [`${durationMs}ms`]),
		url,
	].join(" ");
}

function describeRequestDetails(request: NetworkRequestDetails & { tab: string }) {
	const { requestHeaders = {}, headers = {}, timings = {}, ...fields } = request;
	const lines = (values: object, indent = "") => Object.entries(values).map(([name, value]) => `${indent}${name}: ${value}`);
	const section = (name: string, values: object) => {
		const content = lines(values, "  ");
		return content.length > 0 ? [`${name}:`, ...content] : [];
	};
	return [
		...lines(fields),
		...section("requestHeaders", requestHeaders),
		...section("responseHeaders", headers),
		...section("timings", timings),
	].join("\n");
}

export function describeList<T>(describe: (entry: T) => string, emptyMessage: string) {
	return ({ entries, omitted, discarded }: EventList<T>) => [
		...(discarded > 0 ? [`… Firefox recorded ${discarded} older entries, but they were discarded.`] : []),
		...(omitted > 0 ? [`… ${omitted} older entries match. Increase --limit to list them.`] : []),
		...(entries.length > 0 ? entries.map(describe) : [emptyMessage]),
	].join("\n");
}

export function addDiagnosticsCommands(program: Command) {
	program.commandsGroup("Diagnostics:");

	const consoleCommand = program
		.command("console")
		.description("list or clear the console messages and page errors of a tab")
		.addHelpText("after", "\nThe default command is list. Run `firefox console list --help` for its options.");
	consoleCommand
		.command("list", { isDefault: true })
		.description("list console messages and page errors, oldest first")
		.addOption(new Option("--level <level...>", "match any listed level exactly; repeat --level to include more")
			.choices(["debug", "info", "warn", "error"]))
		.addOption(limitOption())
		.addOption(tabOption())
		.action(async (options: BrowsingMethods["listConsole"]["params"]) => printResult(
			await browse("listConsole", options),
			describeList(describeConsoleEntry, "(no console messages)"),
			program.opts(),
		));
	consoleCommand
		.command("clear")
		.description("delete the recorded messages of a tab")
		.addOption(tabOption())
		.action(async ({ tab }: TabTarget) => printResult(
			await browse("clearConsole", { tab }),
			(cleared) => `✓ Cleared the console messages of ${cleared.tab}`,
			program.opts(),
		));

	const network = program
		.command("network")
		.description("list, inspect or clear the network requests of a tab")
		.addHelpText("after", "\nThe default command is list. Run `firefox network list --help` for its options.");
	network
		.command("list", { isDefault: true })
		.description("list network requests, oldest first")
		.option("--failed", "list only requests without a complete response; for HTTP errors, use --status")
		.addOption(new Option("--status <status>", "list only this HTTP status, for example 404 or 4xx").argParser(parseStatus))
		.option("--method <method>", "list only this HTTP method")
		.option("--url <part>", "list only URLs that contain this text")
		.addOption(limitOption())
		.addOption(tabOption())
		.action(async (options: BrowsingMethods["listNetwork"]["params"]) => printResult(
			await browse("listNetwork", options),
			describeList(describeRequest, "(no requests)"),
			program.opts(),
		));
	withSaveOptions(network.command("get"))
		.description("show headers, timings and available bodies; save to include full text and Base64 binary data")
		.argument("[id]", "request ID from the list", parseRequestId)
		.option("--url <url>", "exact URL instead of a request ID")
		.action(async (id: string | undefined, { url, saveTo }: SaveOptions & { url?: string }, command: Command) => {
			if (Boolean(id) === Boolean(url)) command.error("error: supply a request ID or --url, not both");
			const result = await browse("getRequest", { id, url, full: Boolean(saveTo) });
			await outputResult(command, result, describeRequestDetails, "network");
		});
	network
		.command("clear")
		.description("delete the recorded requests of a tab")
		.addOption(tabOption())
		.action(async ({ tab }: TabTarget) => printResult(
			await browse("clearNetwork", { tab }),
			(cleared) => `✓ Cleared the requests of ${cleared.tab}`,
			program.opts(),
		));
}
