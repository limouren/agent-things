import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runCli, serviceRequest, startBrowsing } from "./support.ts";

test("commands use the selected tab, and never guess after it closes", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	const [article, page] = [`${baseUrl}/article.html`, `${baseUrl}/page.html`];
	const selected = async () => (await json("tabs"))
		.filter((tab: { selected: boolean }) => tab.selected)
		.map((tab: { id: string }) => tab.id);

	assert.deepEqual(await json("open", article), { tab: "t1", url: article });
	assert.deepEqual(await json("open", page, "--new"), { tab: "t2", url: page });
	assert.deepEqual(await json("open", article, "--new"), { tab: "t3", url: article });

	await json("tabs", "select", "t2");
	assert.equal((await json("read")).url, page);
	assert.equal((await json("snapshot")).url, page);
	assert.equal((await json("read", "--tab", "t1")).url, article);
	assert.deepEqual(await selected(), ["t2"]);

	await json("tabs", "close", "t2");
	assert.deepEqual(await selected(), []);
	for (const args of [["read"], ["read", "--tab", "t2"]]) {
		const { exitCode, stderr } = await runCli(cacheDir, ...args);
		assert.equal(exitCode, 1);
		assert.match(stderr, /Run `firefox tabs`/);
	}

	assert.deepEqual(await json("open", page), { tab: "t4", url: page });
	await json("tabs", "close", "t4");
	await json("tabs", "close", "t3");
	assert.equal((await json("read")).url, article);
	assert.match((await runCli(cacheDir, "tabs", "close", "t1")).stderr, /only tab/);
});

test("navigation readiness and history use the requested tab", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	const page = `${baseUrl}/page.html`;
	const article = `${baseUrl}/article.html`;
	assert.deepEqual(await json("open", page, "--wait", "none"), { tab: "t1", url: page, started: true });
	await json("wait", "--text", "Saved.");
	await json("open", article, "--wait", "complete");
	await json("open", "about:blank", "--new", "--wait", "interactive");
	assert.deepEqual(await json("history", "back", "--tab", "t1"), { tab: "t1", url: page });
	assert.equal((await json("snapshot", "--tab", "t1")).url, page);
	assert.deepEqual(await json("history", "forward", "--tab", "t1"), { tab: "t1", url: article });
	assert.equal((await json("snapshot")).url, "about:blank");
	assert.match((await runCli(cacheDir, "history", "forward", "--tab", "t1")).stderr, /no such history entry/);
});

test("read uses the live page, or loads a URL separately, and keeps code whitespace", async (t) => {
	const { json, baseUrl } = await startBrowsing(t);
	const page = `${baseUrl}/page.html`;
	await json("open", page);
	await json("fill", "css=#state", "Edited.");

	const [live, loaded, article] = await Promise.all([
		json("read"),
		json("read", page),
		json("read", `${baseUrl}/article.html`),
	]);
	const code = [
		"```\ndef total(items):\n    if items:\n        return  sum(items) , None .\n\n\n    return 0\n```",
		"```\nroot\n    child_one\n```",
	].join("\n\n");
	assert.deepEqual(live, { url: page, title: "Fixture page", content: `Edited.\n\n${code}` });
	assert.deepEqual(loaded, { url: page, title: "Fixture page", content: `Saved.\n\n${code}` });
	assert.match(article.content, /stable content/);
	assert.match((await json("read")).content, /^Edited\./);
});

test("the services reject javascript: URLs that bypass the CLI", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	const url = " JAVA\nscript:document.title='changed'";
	const error = { name: "FirefoxError", message: "javascript: URLs are not allowed." };
	await json("open", `${baseUrl}/article.html`);
	const tabs = await json("tabs");

	for (const params of [{ url }, { url, newTab: true }]) {
		assert.deepEqual(await serviceRequest(cacheDir, "interactive", "open", params), { error });
	}
	assert.deepEqual(await json("tabs"), tabs);

	await json("read", `${baseUrl}/article.html`);
	assert.deepEqual(await serviceRequest(cacheDir, "content", "extract", { url }), { error });
});

test("cookie values are redacted unless requested", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	await json("open", `${baseUrl}/page.html`);

	for (const args of [["cookies"], ["cookies", "--json"]]) {
		const { stdout } = await runCli(cacheDir, ...args);
		assert.match(stdout, /session/);
		assert.doesNotMatch(stdout, /secret-value/);
	}
	assert.equal((await json("cookies", "--show-values"))[0].value, "secret-value");
});

test("screenshots follow the viewport and its reset", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	await json("open", `${baseUrl}/page.html`);
	const screenshotSize = async (...args: string[]) => {
		const { path } = await json("screenshot", ...args);
		assert.ok(path.startsWith(cacheDir), path);
		const png = await readFile(path);
		assert.equal(png.toString("latin1", 1, 4), "PNG");
		return [png.readUInt32BE(16), png.readUInt32BE(20)];
	};

	const original = await screenshotSize();
	await json("viewport", "--width", "390", "--height", "300", "--dpr", "2");
	assert.deepEqual(await screenshotSize("--path", join(cacheDir, "shot.png")), [780, 600]);
	assert.deepEqual(await screenshotSize("--selector", "#box"), [200, 100]);
	assert.ok((await screenshotSize("--full-page"))[1] > 6000);

	assert.equal(await json("viewport", "--reset"), null);
	assert.deepEqual(await screenshotSize(), original);
});
