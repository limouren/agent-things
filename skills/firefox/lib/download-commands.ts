import type { Command } from "commander";
import { browse, parseLongTimeoutMs } from "./browsing-commands.ts";
import { describeList, limitOption, timeOfDay } from "./diagnostics-commands.ts";
import { printResult } from "./output.ts";
import type { DownloadInfo } from "./protocol.ts";

function describeDownload({ id, time, filename, url, state, path }: DownloadInfo) {
	return `${id} ${timeOfDay(time)} ${state} ${path ?? filename} from ${url}`;
}

export function addDownloadCommands(program: Command) {
	program.commandsGroup("Downloads:");
	const downloads = program
		.command("downloads")
		.description("list, wait for or clear the downloads of all tabs")
		.addHelpText("after", "\nThe default command is list. To choose the directory, use `firefox start --download-dir`.");
	downloads
		.command("list", { isDefault: true })
		.description("list downloads and their state, oldest first")
		.addOption(limitOption())
		.action(async ({ limit }: { limit: number }) => printResult(
			await browse("listDownloads", { limit }),
			describeList(describeDownload, "(no downloads)"),
			program.opts(),
		));
	downloads
		.command("wait")
		.description("wait until all downloads ended, and list those that no earlier wait listed; fails if one of these failed")
		.option("--timeout <ms>", "how long to wait in milliseconds", parseLongTimeoutMs, 60_000)
		.action(async ({ timeout: timeoutMs }: { timeout: number }) => {
			// The service reports its own timeout.
			const ended = await browse("waitForDownloads", { timeoutMs }, { timeoutMs: timeoutMs + 10_000 });
			printResult(ended, (list) => list.map(describeDownload).join("\n"), program.opts());
			if (ended.some(({ state }) => state === "failed")) process.exitCode = 1;
		});
	downloads
		.command("clear")
		.description("forget the downloads that ended; does not delete files")
		.action(async () => printResult(
			await browse("clearDownloads", {}),
			() => "✓ Cleared the list of downloads. The files stay.",
			program.opts(),
		));
}
