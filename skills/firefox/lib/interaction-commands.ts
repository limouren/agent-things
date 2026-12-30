import { resolve } from "node:path";
import { type Command, CommanderError, InvalidArgumentError, Option } from "commander";
import { browse, tabOption } from "./browsing-commands.ts";
import { describeDialog, hideText, printResult } from "./output.ts";
import type { ActionResult, ElementTarget, TabTarget, WaitCondition } from "./protocol.ts";

const TARGET_HELP = "reference from snapshot or pick, or css=SELECTOR that matches exactly one element";

function parseTarget(value: string): ElementTarget {
	if (/^e\d+$/.test(value)) return { ref: value };
	if (/^css=./s.test(value)) return { selector: value.slice("css=".length) };
	// InvalidArgumentError would show the value, which is a secret if the arguments of fill are in the wrong order.
	throw new CommanderError(
		1,
		"firefox.invalidTarget",
		"Use a reference from `firefox snapshot`, for example e12, or css=SELECTOR to identify the element.",
	);
}

function parseNonEmpty(value: string) {
	if (!value.trim()) throw new InvalidArgumentError("Use a value that is not empty.");
	return value;
}

const MAX_WAIT_MS = 30_000;

function parseWaitTimeoutMs(value: string) {
	const ms = Number(value);
	if (!value.trim() || !Number.isFinite(ms)) throw new InvalidArgumentError("Use a number of milliseconds.");
	return Math.min(MAX_WAIT_MS, Math.max(0, ms));
}

function targetName({ ref, selector }: ElementTarget) {
	return ref ?? selector;
}

export function addInteractionCommands(program: Command) {
	const printAction = (result: ActionResult, summary: string) => printResult(
		result,
		({ dialog }) => [`✓ ${summary}`, ...(dialog ? [describeDialog(dialog)] : [])].join("\n"),
		program.opts(),
	);

	program.commandsGroup("Interaction:");
	program
		.command("click")
		.description("click an element")
		.argument("<target>", TARGET_HELP, parseTarget)
		.option("--double", "double-click the element")
		.addOption(tabOption())
		.action(async (target: ElementTarget, { tab, double }: TabTarget & { double?: boolean }) => {
			const result = await browse("click", { tab, target, double });
			printAction(result, `${double ? "Double-clicked" : "Clicked"} ${targetName(target)}`);
		});
	program
		.command("hover")
		.description("move the mouse to an element")
		.argument("<target>", TARGET_HELP, parseTarget)
		.addOption(tabOption())
		.action(async (target: ElementTarget, { tab }: TabTarget) =>
			printAction(await browse("hover", { tab, target }), `Moved the mouse to ${targetName(target)}`));
	program
		.command("fill")
		.description("replace the value of a field, or select an option by its label or value")
		.argument("<target>", TARGET_HELP, parseTarget)
		.argument("<text>", "new value; use an empty value to clear a text field")
		.addOption(tabOption())
		.exitOverride(hideText)
		.action(async (target: ElementTarget, text: string, { tab }: TabTarget) =>
			printAction(await browse("fill", { tab, target, text }), `Filled ${targetName(target)}`));
	program
		.command("fill-form")
		.description("fill fields in order, for example: fill-form e1 Alice e2 Smith")
		.argument("<fields...>", "pairs of target and value; use an empty value to clear a field")
		.addOption(tabOption())
		.exitOverride(hideText)
		.action(async (args: string[], { tab }: TabTarget, command: Command) => {
			if (args.length % 2) command.error("error: supply a value for each target");
			const fields = [];
			for (let i = 0; i < args.length; i += 2) fields.push({ target: parseTarget(args[i]), text: args[i + 1] });
			const result = await browse("fillForm", { tab, fields });
			printAction(result, `Filled ${result.filled} of ${fields.length} fields`);
		});
	program
		.command("type")
		.description("type into the focused field or a target without removing its value; a line break presses Enter")
		.argument("<target-or-text>", "text for the current focus, or a target followed by text")
		.argument("[text]", "text to type when a target is given")
		.option("--submit-key <key>", "press this key after typing, for example Enter", parseNonEmpty)
		.addOption(tabOption())
		.exitOverride(hideText)
		.action(async (first: string, second: string | undefined, { tab, submitKey }: TabTarget & { submitKey?: string }) => {
			const target = second === undefined ? undefined : parseTarget(first);
			const result = await browse("type", { tab, target, text: second ?? first, submitKey });
			printAction(result, target ? `Typed into ${targetName(target)}` : "Typed at the current focus");
		});
	program
		.command("key")
		.description("press a key, with optional modifiers")
		.argument("<key>", "for example Enter, Tab, ArrowDown, ctrl+shift+a or cmd+k", parseNonEmpty)
		.argument("[target]", `${TARGET_HELP}; without it, use the focused element`, parseTarget)
		.addOption(tabOption())
		.action(async (key: string, target: ElementTarget | undefined, { tab }: TabTarget) =>
			printAction(await browse("key", { tab, key, target }), `Pressed ${key}`));
	program
		.command("drag")
		.description("drag an element to another element")
		.argument("<source>", TARGET_HELP, parseTarget)
		.argument("<destination>", TARGET_HELP, parseTarget)
		.addOption(tabOption())
		.action(async (target: ElementTarget, destination: ElementTarget, { tab }: TabTarget) => printAction(
			await browse("drag", { tab, target, destination }),
			`Dragged ${targetName(target)} to ${targetName(destination)}`,
		));
	program
		.command("upload")
		.description("select a file in a file control")
		.argument("<target>", TARGET_HELP, parseTarget)
		.argument("<file>", "path of the file")
		.addOption(tabOption())
		.action(async (target: ElementTarget, file: string, { tab }: TabTarget) => {
			// The working directory of the service differs from the caller's.
			const path = resolve(file);
			printAction(await browse("upload", { tab, target, path }), `Selected ${path} in ${targetName(target)}`);
		});
	program
		.command("wait")
		.description("wait until the page shows a text or an element, or has a URL")
		.addOption(new Option("--text <text>", "wait for this visible text (case-sensitive)")
			.argParser(parseNonEmpty).conflicts(["selector", "url"]))
		.addOption(new Option("--selector <css>", "search the document, open shadow roots and same-origin frames")
			.argParser(parseNonEmpty).conflicts("url"))
		.addOption(new Option("--url <part>", "wait for a URL that contains this text").argParser(parseNonEmpty))
		.addOption(new Option("--gone", "wait until the text or element is not visible").conflicts("url"))
		.option("--timeout <ms>", `milliseconds to wait (0 checks once, capped at ${MAX_WAIT_MS})`, parseWaitTimeoutMs, 5_000)
		.addOption(tabOption())
		.action(async (
			{ tab, timeout: timeoutMs, ...condition }: TabTarget & WaitCondition & { timeout: number },
			command: Command,
		) => {
			if (condition.text === undefined && condition.selector === undefined && condition.url === undefined) {
				command.error("error: use --text, --selector or --url");
			}
			// The service reports its own timeout. The margin covers commands that run before this one.
			const result = await browse("wait", { tab, condition, timeoutMs }, { timeoutMs: timeoutMs + 120_000 });
			printResult(result, ({ url }) => `✓ Ready: ${url}`, program.opts());
		});
}
