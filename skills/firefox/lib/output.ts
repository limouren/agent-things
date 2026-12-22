import { CommanderError } from "commander";
import { FirefoxError } from "./ipc.ts";

export interface OutputOptions {
	json?: boolean;
}

export function printResult<T>(result: T, formatHuman: (result: T) => string, { json }: OutputOptions) {
	console.log(json ? JSON.stringify(result) : formatHuman(result));
}

function printError(name: string, message: string, { json }: OutputOptions) {
	console.error(json ? JSON.stringify({ error: { name, message } }) : `✗ ${message}`);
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
