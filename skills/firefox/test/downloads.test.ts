import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Browser } from "puppeteer-core";
import { Downloads } from "../lib/downloads.ts";

/** Answers like a Firefox version that does not have the given method or events. */
function oldFirefox(errors: Record<string, string>) {
	const connection = Object.assign(new EventEmitter(), {
		send: async (method: string) => {
			if (errors[method]) throw new Error(`Protocol error (${method}): ${errors[method]}`);
		},
	});
	return { browser: { connection, pages: async () => [] } as unknown as Browser, connection };
}

const UNSUPPORTED = /does not report downloads completely\. Update Firefox/;

test("a Firefox without download events starts, but reports that downloads are unsupported", async () => {
	const { browser } = oldFirefox({ "session.subscribe": "invalid argument browsingContext.downloadEnd is not a valid event name" });
	const downloads = await Downloads.attach(browser);
	assert.throws(() => downloads.list(10), UNSUPPORTED);
	assert.throws(() => downloads.clear(), UNSUPPORTED);
	await assert.rejects(downloads.wait({ timeoutMs: 1_000, signal: new AbortController().signal }), UNSUPPORTED);
});

test("a wait ends if Firefox does not identify its downloads", async () => {
	const { browser, connection } = oldFirefox({});
	const downloads = await Downloads.attach(browser);
	const waiting = downloads.wait({ timeoutMs: 1_000, signal: new AbortController().signal });
	connection.emit("browsingContext.downloadWillBegin", {
		context: "1", navigation: null, timestamp: 0, url: "http://localhost/a", suggestedFilename: "a",
	});
	await assert.rejects(waiting, UNSUPPORTED);
});

test("a Firefox that cannot change the download directory rejects the option", async () => {
	const { browser } = oldFirefox({ "browser.setDownloadBehavior": "unknown command browser.setDownloadBehavior" });
	await assert.rejects(Downloads.attach(browser, "/tmp/files"), /does not support --download-dir/);
	await Downloads.attach(browser);
});
