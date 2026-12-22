import type { Command } from "commander";
import { browse, tabOption } from "./browsing-commands.ts";
import { describeDialog, dialogSummary, hideText, printResult } from "./output.ts";
import type { ActionResult, TabTarget } from "./protocol.ts";

export function addDialogCommands(program: Command) {
	const printAnswer = (result: ActionResult, summary: string) => printResult(
		result,
		({ tab, dialog }) => [`✓ ${summary} the dialog in ${tab}`, ...(dialog ? [describeDialog(dialog)] : [])].join("\n"),
		program.opts(),
	);

	program.commandsGroup("Interaction:");
	const dialogCommand = program
		.command("dialog")
		.description("show, accept or dismiss the dialogs that pages open")
		.addHelpText("after", "\nThe default command is status.");
	dialogCommand
		.command("status", { isDefault: true })
		.description("list the open dialogs of all tabs")
		.action(async () => printResult(
			await browse("listDialogs", {}),
			(dialogs) => dialogs.map((dialog) => `${dialog.tab} ${dialogSummary(dialog)}`).join("\n") || "(no open dialogs)",
			program.opts(),
		));
	dialogCommand
		.command("accept")
		.description("accept the dialog of a tab")
		.argument("[text]", "answer to a prompt; without it, use the default value of the prompt")
		.addOption(tabOption())
		.exitOverride(hideText)
		.action(async (text: string | undefined, { tab }: TabTarget) =>
			printAnswer(await browse("answerDialog", { tab, accept: true, text }), "Accepted"));
	dialogCommand
		.command("dismiss")
		.description("cancel the dialog of a tab")
		.addOption(tabOption())
		.action(async ({ tab }: TabTarget) =>
			printAnswer(await browse("answerDialog", { tab, accept: false }), "Dismissed"));
}
