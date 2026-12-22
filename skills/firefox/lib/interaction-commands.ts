import { resolve } from "node:path";
import { type Command, CommanderError, InvalidArgumentError, Option } from "commander";
import { browse, parseTimeout, tabOption } from "./browsing-commands.ts";
import { printResult } from "./output.ts";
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

function targetName({ ref, selector }: ElementTarget) {
	return ref ?? selector;
}

/** Replaces the messages of commander that show arguments, because the text can be a secret. */
function hideText(error: CommanderError) {
	const message = {
		"commander.unknownOption": "unknown option. If the text starts with a dash, put -- before the target.",
		"commander.excessArguments": "too many arguments. Put quotes around the text.",
	}[error.code];
	throw message ? new CommanderError(error.exitCode, error.code, message) : error;
}

export function addInteractionCommands(program: Command) {
	const printAction = (result: ActionResult, summary: string) => printResult(
		result,
		({ dialog }) => dialog
			? `✓ ${summary}\nThe page shows a dialog (${dialog.type}): ${dialog.message}\nClose it in Firefox before you continue.`
			: `✓ ${summary}`,
		program.opts(),
	);

	program.commandsGroup("Interaction:");
	program
		.command("click")
		.description("click an element")
		.argument("<target>", TARGET_HELP, parseTarget)
		.addOption(tabOption())
		.action(async (target: ElementTarget, { tab }: TabTarget) =>
			printAction(await browse("click", { tab, target }), `Clicked ${targetName(target)}`));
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
		.command("type")
		.description("type text into a field without removing its value; a line break presses Enter")
		.argument("<target>", TARGET_HELP, parseTarget)
		.argument("<text>", "text to type")
		.addOption(tabOption())
		.exitOverride(hideText)
		.action(async (target: ElementTarget, text: string, { tab }: TabTarget) =>
			printAction(await browse("type", { tab, target, text }), `Typed into ${targetName(target)}`));
	program
		.command("key")
		.description("press a key, with optional modifiers")
		.argument("<key>", "for example Enter, Tab, ArrowDown, a or Control+Shift+a; modifiers: Alt, Control, Meta, Shift", parseNonEmpty)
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
		.addOption(new Option("--text <text>", "wait for this visible text; letter case does not matter")
			.argParser(parseNonEmpty).conflicts(["selector", "url"]))
		.addOption(new Option("--selector <css>", "wait for a visible element that matches")
			.argParser(parseNonEmpty).conflicts("url"))
		.addOption(new Option("--url <part>", "wait for a URL that contains this text").argParser(parseNonEmpty))
		.addOption(new Option("--gone", "wait until the text or element is not visible").conflicts("url"))
		.option("--timeout <seconds>", "how long to wait", parseTimeout, 30)
		.addOption(tabOption())
		.action(async ({ tab, timeout, ...condition }: TabTarget & WaitCondition & { timeout: number }, command: Command) => {
			if (condition.text === undefined && condition.selector === undefined && condition.url === undefined) {
				command.error("error: use --text, --selector or --url");
			}
			const timeoutMs = timeout * 1000;
			// The service reports its own timeout. The margin covers commands that run before this one.
			const result = await browse("wait", { tab, condition, timeoutMs }, { timeoutMs: timeoutMs + 120_000 });
			printResult(result, ({ url }) => `✓ Ready: ${url}`, program.opts());
		});
}
