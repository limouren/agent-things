import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Command, InvalidArgumentError } from "commander";
import { CACHE_DIR } from "./cache.ts";
import { FirefoxError } from "./ipc.ts";
import { printResult } from "./output.ts";

export interface SaveOptions {
	saveTo?: string | true;
	preview?: number;
}

export function withSaveOptions(command: Command) {
	return command
		.option("--save-to [path]", "save JSON to a new file, an existing directory or the default output directory")
		.option("--preview <count>", "show the first N characters of saved JSON", (value) => {
			const count = Number(value);
			if (!value.trim() || !Number.isSafeInteger(count) || count < 0) throw new InvalidArgumentError("Use a nonnegative integer.");
			return count;
		})
		.hook("preAction", (command) => {
			const { saveTo, preview } = command.opts<SaveOptions>();
			if (preview !== undefined && !saveTo) command.error("error: --preview requires --save-to");
		});
}

export async function outputResult<T>(
	command: Command,
	result: T,
	describe: (value: T) => string,
	prefix: string,
) {
	const { saveTo, preview } = command.opts<SaveOptions>();
	if (!saveTo) return printResult(result, describe, command.optsWithGlobals());
	const destination = saveTo === true ? join(CACHE_DIR, "output") : resolve(saveTo);
	const contents = JSON.stringify(result, null, 2);
	let path = destination;
	try {
		if (saveTo === true) await mkdir(destination, { recursive: true, mode: 0o700 });
		const info = await stat(destination).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (info?.isDirectory()) path = join(destination, `${prefix}-${randomUUID()}.json`);
		await writeFile(path, contents, { flag: "wx", mode: 0o600 });
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (!code) throw error;
		throw new FirefoxError(`Cannot save ${path} (${code}).`, { cause: error });
	}
	const saved = { path, bytes: Buffer.byteLength(contents), preview: preview ? contents.slice(0, preview) : undefined };
	printResult(saved, ({ path, preview }) => preview ? `${path}\n${preview}` : path, command.optsWithGlobals());
}
