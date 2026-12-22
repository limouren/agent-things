import { CommanderError } from "commander";
import { FirefoxError } from "./ipc.ts";
import type { DialogInfo } from "./protocol.ts";

export interface OutputOptions {
	json?: boolean;
}

export function printResult<T>(result: T, formatHuman: (result: T) => string, { json }: OutputOptions) {
	console.log(json ? JSON.stringify(result) : formatHuman(result));
}

export function dialogSummary({ type, message, defaultValue }: DialogInfo) {
	return `(${type}): ${message}${defaultValue ? ` [default: ${defaultValue}]` : ""}`;
}

export function describeDialog(dialog: DialogInfo) {
	return `The page shows a dialog ${dialogSummary(dialog)}\n`
		+ "Run `firefox dialog accept` or `firefox dialog dismiss` before you continue.";
}

function printError(name: string, message: string, { json }: OutputOptions) {
	console.error(json ? JSON.stringify({ error: { name, message } }) : `✗ ${message}`);
}

/** Replaces the messages of commander that show arguments, because the text can be a secret. */
export function hideText(error: CommanderError) {
	const message = {
		"commander.unknownOption": "unknown option. If the text starts with a dash, put -- before the arguments.",
		"commander.excessArguments": "too many arguments. Put quotes around the text.",
	}[error.code];
	throw message ? new CommanderError(error.exitCode, error.code, message) : error;
}

export function handleError(error: unknown, options: OutputOptions) {
	if (error instanceof CommanderError) {
		process.exitCode = error.exitCode;
		const helpWasPrinted = error.exitCode === 0 || error.code === "commander.help";
		if (!helpWasPrinted) {
			printError("UsageError", error.message.replace(/^error: /, ""), options);
		}
		return;
	}
	if (error instanceof FirefoxError) {
		process.exitCode = 1;
		printError(error.name, error.message, options);
		return;
	}
	throw error;
}
