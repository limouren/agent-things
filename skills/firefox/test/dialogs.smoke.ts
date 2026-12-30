import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { runCli, startBrowsing } from "./support.ts";

async function openDialogs(t: TestContext) {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	const url = `${baseUrl}/dialogs.html`;
	await json("open", url);
	return {
		cacheDir,
		json,
		url,
		waitForLog: (text: string) => json("wait", "--text", text, "--timeout", "5000"),
		assertFails: async (message: RegExp, ...args: string[]) => {
			const { exitCode, stdout, stderr } = await runCli(cacheDir, ...args);
			assert.equal(exitCode, 1, stdout);
			assert.match(stderr, message);
			return stderr;
		},
	};
}

test("dialogs are accepted, dismissed and answered with a text", async (t) => {
	const { cacheDir, json, waitForLog, assertFails } = await openDialogs(t);
	assert.deepEqual(await json("dialog"), []);
	await assertFails(/shows no dialog/, "dialog", "accept");

	const confirm = { type: "confirm", message: "Delete it?" };
	assert.deepEqual(await json("click", "css=#confirm"), { tab: "t1", dialog: confirm });
	assert.deepEqual(await json("dialog", "status"), [{ tab: "t1", ...confirm }]);
	assert.deepEqual(await json("dialog", "accept"), { tab: "t1" });
	await waitForLog("confirm=true");
	await json("click", "css=#confirm");
	await json("dialog", "dismiss");
	await waitForLog("confirm=false");

	const prompt = { type: "prompt", message: "New name?", defaultValue: "old" };
	for (const [answer, expected] of [
		[["accept", "new"], "prompt=new"],
		[["accept"], "prompt=old"],
		[["accept", "--", "-1"], "prompt=-1"],
		[["dismiss"], "prompt=null"],
	] as const) {
		assert.deepEqual(await json("click", "css=#prompt"), { tab: "t1", dialog: prompt });
		assert.equal((await runCli(cacheDir, "dialog", ...answer)).exitCode, 0);
		await waitForLog(expected);
	}
});

test("an open dialog stops input and waits, but not the session", async (t) => {
	const { json, waitForLog, assertFails } = await openDialogs(t);

	assert.equal((await json("click", "css=#twice")).dialog.message, "First");
	await assertFails(/shows a dialog \(alert\): First\nRun `firefox dialog accept`/, "click", "css=#confirm");
	for (const args of [
		["wait", "--text", "both closed"],
		["viewport", "--width", "400", "--height", "500"],
		["screenshot", "--selector", "#twice"],
		["open", "about:blank"],
	]) {
		await assertFails(/shows a dialog/, ...args);
	}
	await assertFails(/takes no text, because its type is alert/, "dialog", "accept", "text");
	assert.equal((await json("tabs")).length, 1);
	assert.equal((await json("dialog", "accept")).dialog.message, "Second");
	assert.deepEqual(await json("dialog", "accept"), { tab: "t1" });
	await waitForLog("both closed");

	// The dialog opens after the click ended.
	assert.deepEqual(await json("click", "css=#later"), { tab: "t1" });
	await assertFails(/opened a dialog \(alert\) during the wait/, "wait", "--text", "continued");
	await json("dialog", "accept");
	await waitForLog("continued");
});

test("a dialog can be answered while another command waits", async (t) => {
	const { json, waitForLog } = await openDialogs(t);
	await json("open", "about:blank", "--new");
	await json("click", "css=#confirm", "--tab", "t1");
	const waiting = json("wait", "--text", "never", "--timeout", "15000").then(() => "ended", () => "ended");
	await json("dialog", "accept", "--tab", "t1");
	assert.equal(await Promise.race([waiting, "still waiting"]), "still waiting");
	await waiting;
	await json("tabs", "select", "t1");
	await waitForLog("confirm=true");
});

test("dialogs of page loads, frames and new tabs are reported", async (t) => {
	const { json, url, waitForLog } = await openDialogs(t);

	const loading = await json("open", `${url}?load`);
	assert.deepEqual(loading.dialog, { type: "alert", message: "On load" });
	await json("dialog", "accept");
	await waitForLog("loaded");

	await json("open", url);
	await json("wait", "--text", "Frame alert");
	const { elements } = await json("snapshot");
	const button = elements.find(({ name }: { name?: string }) => name === "Frame alert");
	assert.equal((await json("click", button.ref)).dialog.message, "In frame");
	await json("dialog", "accept");
	assert.deepEqual(await json("dialog"), []);

	assert.deepEqual(await json("click", "css=#popup"), { tab: "t1" });
	let dialogs = [];
	for (let attempt = 0; attempt < 20 && dialogs.length === 0; attempt += 1) dialogs = await json("dialog");
	assert.deepEqual(dialogs, [{ tab: "t2", type: "alert", message: "On load" }]);
	await json("dialog", "accept", "--tab", "t2");
	await json("wait", "--text", "loaded", "--tab", "t2");

	await json("click", "css=#guard");
	assert.equal((await json("open", `${url}?left`)).dialog.type, "beforeunload");
	assert.equal((await json("dialog", "dismiss")).dialog, undefined);
	assert.equal((await json("tabs"))[0].url, url);
	assert.equal((await json("open", `${url}?left`)).dialog.type, "beforeunload");
	await json("dialog", "accept");
	await json("wait", "--url", "?left");
});
