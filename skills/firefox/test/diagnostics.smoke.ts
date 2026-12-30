import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { ConsoleEntry, NetworkRequest } from "../lib/protocol.ts";
import { runCli, startBrowsing } from "./support.ts";

test("console and network events are recorded per tab without secrets", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	await json("open", `${baseUrl}/page.html`);
	await json("console", "clear");
	await json("network", "clear");
	// A new tab proves that the recording starts before the first navigation.
	await json("open", `${baseUrl.replace("//", "//user:secret-value@")}/diagnostics.html`, "--new");
	await json("wait", "--text", "Requests ended");

	const messages = (await json("console")).entries as ConsoleEntry[];
	const texts = (entries: ConsoleEntry[]) => entries.map(({ level, type, text }) => `${level} ${type} ${text}`).sort();
	assert.deepEqual(texts(messages), [
		"error console Save failed: TypeError: no network",
		"error exception RangeError: Not handled",
		'info console Elements {"titles":["[node]"],"map":{"{\\"id\\":1}":"one"}}',
		"info console From a data URL",
		"info console Inside frame",
		'info console Loading {"step":1,"password":"(redacted)"}',
		"warn console Slow response from /api?access_token=(redacted)&page=2",
	]);
	assert.match(messages.find(({ text }) => text.startsWith("Save"))!.stack[0], /\/diagnostics\.html:10:\d+$/);
	assert.equal(
		messages.find(({ text }) => text === "From a data URL")!.stack[0].replace(/:\d+:\d+\)$/, ")"),
		`${"long".repeat(25)}… (data:text/javascript,(redacted))`,
	);
	assert.deepEqual(texts((await json("console", "--level", "error")).entries), texts(messages).slice(0, 2));
	assert.deepEqual(texts((await json("console", "--level", "warn")).entries), texts(messages).slice(-1));
	const problems = await json("console", "--level", "warn", "--level", "error");
	assert.deepEqual(problems.entries, messages.filter(({ level }) => level === "warn" || level === "error"));

	const list = async (...args: string[]) => (await json("network", ...args)).entries as NetworkRequest[];
	assert.equal((await list("--url", "data:text/javascript,(redacted)")).length, 1);
	const [disconnected, ...otherFailures] = await list("--failed");
	assert.equal(otherFailures.length, 0);
	assert.match(disconnected.url, /\/disconnect$/);
	assert.match(disconnected.failure!, /^NS_ERROR/);
	assert.equal(disconnected.status, undefined);

	const [missing, ...otherErrors] = await list("--status", "4xx");
	assert.equal(otherErrors.length, 0);
	assert.deepEqual([missing.method, missing.status, missing.state], ["POST", 404, "finished"]);
	assert.deepEqual(await list("--method", "post", "--url", "/missing"), [missing]);
	assert.deepEqual(await list("--status", "404", "--method", "GET"), []);

	const [redirect] = await list("--status", "302");
	const [redirected] = await list("--url", "/page.html");
	const details = await json("network", "get", redirected.id);
	assert.equal(details.tab, "t2");
	assert.equal(details.redirectedFrom, redirect.id);
	assert.match((await json("network", "get", redirect.id)).responseBody, /redirect/);
	assert.match(details.headers["content-type"], /^text\/html/);
	assert.ok(details.durationMs >= 0 && details.timings.waitMs >= 0, JSON.stringify(details));

	for (const args of [["console"], ["network"], ["network", "get", redirect.id], ["network", "get", missing.id]]) {
		for (const format of [[], ["--json"]]) {
			const { exitCode, stdout, stderr } = await runCli(cacheDir, ...args, ...format);
			assert.equal(exitCode, 0, stderr);
			assert.match(stdout, /redacted/);
			assert.doesNotMatch(stdout, /secret-value/);
		}
	}

	assert.deepEqual((await json("console", "--tab", "t1")).entries, []);
	assert.deepEqual((await json("network", "--tab", "t1")).entries, []);

	await json("network", "clear", "--tab", "t1");
	assert.equal((await json("network", "get", missing.id)).status, 404);
	await json("tabs", "close", "t2");
	const closed = await runCli(cacheDir, "network", "get", missing.id);
	assert.equal(closed.exitCode, 1);
	assert.match(closed.stderr, /No recorded request has the ID/);
});

test("console lists are limited, and clear removes the messages", async (t) => {
	const { json, baseUrl } = await startBrowsing(t);
	await json("open", `${baseUrl}/diagnostics.html`);
	await json("wait", "--text", "Requests ended");
	await json("console", "clear");
	await json("click", "css=#many");

	const { entries, omitted, discarded } = await json("console");
	assert.deepEqual([entries.length, omitted, discarded], [50, 450, 100]);
	assert.equal(entries.at(-1).text, "Message 600");
	assert.equal((await json("console", "--limit", "1000")).entries[0].text, "Message 101");

	assert.deepEqual(await json("console", "clear"), { tab: "t1" });
	assert.deepEqual(await json("console"), { tab: "t1", entries: [], omitted: 0, discarded: 0 });
	await json("network", "clear");
	assert.deepEqual((await json("network")).entries, []);
});

test("network get fetches bodies only for the selected request and saves untruncated JSON", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	await json("open", `${baseUrl}/page.html`);
	await json("network", "clear");
	const post = `async () => (await fetch('/payload', {
		method: 'POST', headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer hidden'},
		body: JSON.stringify({name: 'Alice', password: 'hidden'})
	})).status`;
	await json("eval", post);
	const url = `${baseUrl}/payload`;
	const [entry] = (await json("network", "--url", url)).entries;
	assert.ok(!("responseBody" in entry) && !("requestHeaders" in entry) && !("bidiId" in entry));
	const details = await json("network", "get", "--url", url);
	assert.equal(details.id, entry.id);
	assert.equal(details.requestHeaders["content-type"], "application/json");
	assert.deepEqual(JSON.parse(details.requestBody), { name: "Alice", password: "(redacted)" });
	assert.doesNotMatch(JSON.stringify(details), /hidden/);
	assert.ok(details.responseBody.endsWith("…"));
	const saved = await json("network", "get", entry.id, "--save-to", cacheDir, "--preview", "10");
	const file = await readFile(saved.path, "utf8");
	assert.doesNotMatch(file, /hidden/);
	assert.equal(saved.preview, file.slice(0, 10));
	assert.equal(JSON.parse(JSON.parse(file).responseBody).text.length, 60_000);
	await json("eval", post);
	assert.match((await runCli(cacheDir, "network", "get", "--url", url)).stderr, /Multiple matches/);
	await json("eval", "async () => (await fetch('/binary')).status");
	const [binary] = (await json("network", "--url", "/binary")).entries;
	assert.match((await json("network", "get", binary.id)).responseBody, /binary data/);
	const output = await json("network", "get", binary.id, "--save-to");
	const bytes = JSON.parse(await readFile(output.path, "utf8"));
	assert.equal(bytes.responseBodyEncoding, "base64");
	assert.equal(bytes.responseBody, "AP8B");
});
