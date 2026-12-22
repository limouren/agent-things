import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { DownloadInfo } from "../lib/protocol.ts";
import { runCli, startBrowsing } from "./support.ts";

test("downloads are saved, reported once by wait, and cleared without deleting files", async (t) => {
	const { cacheDir, downloadDir, json, baseUrl } = await startBrowsing(t);
	const list = async () => (await json("downloads")).entries as DownloadInfo[];
	assert.equal((await json("status")).downloadDir, downloadDir);
	await json("open", `${baseUrl}/downloads.html`);
	assert.deepEqual(await list(), []);

	await json("click", "css=#report");
	const [report, ...others] = await json("downloads", "wait") as DownloadInfo[];
	assert.deepEqual(others, []);
	assert.deepEqual({ ...report, time: "" }, {
		id: "d1",
		time: "",
		filename: "report.txt",
		url: `${baseUrl}/download/report.txt?token=(redacted)`,
		state: "complete",
		path: join(downloadDir, "report.txt"),
	});
	assert.equal(await readFile(report.path!, "utf8"), "first second");

	const none = await runCli(cacheDir, "downloads", "wait", "--timeout", "0.5");
	assert.equal(none.exitCode, 1);
	assert.match(none.stderr, /Waited 0.5 seconds for a download to start/);

	await json("click", "css=#slow");
	const early = await runCli(cacheDir, "downloads", "wait", "--timeout", "0.3");
	assert.equal(early.exitCode, 1);
	assert.match(early.stderr, /Waited 0.3 seconds for (the end of d2 slow.txt|a download to start)/);
	await json("wait", "--text", "Slow");
	assert.equal((await list()).at(-1)!.state, "in-progress");
	await json("downloads", "clear");
	assert.deepEqual((await list()).map(({ filename }) => filename), ["slow.txt"]);
	const [slow] = await json("downloads", "wait") as DownloadInfo[];
	assert.deepEqual([slow.id, slow.state], ["d2", "complete"]);

	await json("click", "css=#broken");
	await json("click", "css=#report");
	const failed = await runCli(cacheDir, "downloads", "wait", "--json");
	assert.equal(failed.exitCode, 1);
	assert.equal(failed.stderr, "");
	assert.deepEqual(
		(JSON.parse(failed.stdout) as DownloadInfo[]).map(({ filename, state, path }) => [filename, state, path]),
		[["broken.txt", "failed", undefined], ["report(1).txt", "complete", join(downloadDir, "report(1).txt")]],
	);

	await json("downloads", "clear");
	assert.deepEqual(await list(), []);
	for (const { path } of [report, slow]) assert.equal(await readFile(path!, "utf8"), "first second");
});

test("open reports a download and leaves the tab usable", async (t) => {
	const { json, baseUrl } = await startBrowsing(t);
	const page = `${baseUrl}/downloads.html`;
	await json("open", page);
	assert.deepEqual(await json("open", `${baseUrl}/download/report.txt`), { tab: "t1", url: page, download: "d1" });
	assert.equal((await json("downloads", "wait"))[0].state, "complete");
	assert.deepEqual(await json("open", `${page}?again`), { tab: "t1", url: `${page}?again` });
});

test("start does not reuse a session with a different download directory", async (t) => {
	const { cacheDir, downloadDir, json } = await startBrowsing(t);
	const other = join(cacheDir, "other");
	await mkdir(other);
	const { exitCode, stderr } = await runCli(cacheDir, "start", "--no-profile", "--download-dir", other);
	assert.equal(exitCode, 1);
	assert.match(stderr, /already running with .*downloads, not .*other, for downloads/);
	assert.equal((await json("start", "--no-profile")).downloadDir, downloadDir);
});
