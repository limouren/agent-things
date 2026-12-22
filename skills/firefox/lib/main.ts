import { Command } from "commander";
import { addBrowsingCommands } from "./browsing-commands.ts";
import { addDiagnosticsCommands } from "./diagnostics-commands.ts";
import { addDialogCommands } from "./dialog-commands.ts";
import { addDownloadCommands } from "./download-commands.ts";
import { addInteractionCommands } from "./interaction-commands.ts";
import { handleError, type OutputOptions } from "./output.ts";
import { addSessionCommands } from "./session-commands.ts";

export async function main(argv: string[]) {
	const program = new Command("firefox")
		.description("Control a local Firefox session")
		.option("--json", "print results to stdout and errors to stderr as JSON")
		.configureHelp({ showGlobalOptions: true })
		// handleError prints usage errors, so that they follow --json.
		.configureOutput({ outputError: () => {} })
		.exitOverride();
	addSessionCommands(program);
	addBrowsingCommands(program);
	addInteractionCommands(program);
	addDialogCommands(program);
	addDownloadCommands(program);
	addDiagnosticsCommands(program);

	try {
		await program.parseAsync(argv);
	} catch (error) {
		handleError(error, program.opts<OutputOptions>());
	}
}
