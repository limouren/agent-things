import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import type { PageSnapshot } from "../lib/protocol.ts";
import { runCli, serviceRequest, startBrowsing } from "./support.ts";

async function openInteractions(t: TestContext) {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	await json("open", `${baseUrl}/interactions.html`);
	await json("wait", "--text", "Inside frame");
	const { elements }: PageSnapshot = await json("snapshot");
	return {
		cacheDir,
		json,
		baseUrl,
		ref: (name: string) => {
			const element = elements.find((candidate) => candidate.name === name);
			assert.ok(element, `The snapshot has no element named ${name}`);
			return element.ref;
		},
		assertLog: async (expected: string) => {
			const { elements: [output] }: PageSnapshot = await json("snapshot", "--selector", "#log");
			assert.equal(output?.name, expected);
		},
		assertFails: async (message: RegExp, ...args: string[]) => {
			const { exitCode, stdout, stderr } = await runCli(cacheDir, ...args);
			assert.equal(exitCode, 1, stdout);
			assert.match(stderr, message);
			return stderr;
		},
	};
}

test("fields receive trusted input and report their changes", async (t) => {
	const { json, ref, assertLog, assertFails } = await openInteractions(t);

	await json("fill", ref("Name"), "new");
	await assertLog("name=new trusted=true");
	await json("key", "End", ref("Name"));
	await json("type", ref("Name"), "er");
	await assertLog("name=newer trusted=true");
	await json("key", "Control+a");
	await json("key", "Backspace");
	await assertLog("name= trusted=true");
	await json("key", "ctrl+shift+k");
	await assertLog("shortcut trusted=true");
	await json("type", "test", "--submit-key", "Enter");
	await assertLog("submitted");

	await json("fill", ref("Note"), "one\ntwo");
	await assertLog("note=one two trusted=true");
	await json("fill", ref("Note"), "");
	await assertLog("note= trusted=true");
	await json("fill", ref("Plan"), "Team");
	await assertLog("plan=t trusted=false");
	await json("fill", ref("Date"), "2024-02-29");
	await assertLog("date=2024-02-29 trusted=false");

	await assertFails(/has no option/, "fill", ref("Plan"), "Large");
	await assertFails(/option is disabled/, "fill", ref("Plan"), "Old");
	await assertFails(/does not accept this value/, "fill", ref("Date"), "2024-02-30");
	await assertFails(/is not a text field/, "type", ref("Later"), "text");
	await assertFails(/Unknown key/, "key", "Control+Entr");
	await json("type", ref("Name"), "a");
	await assertLog("name=testa trusted=true");
});

test("batch fill accepts target/value pairs and typing uses the focused frame", async (t) => {
	const { json, ref, assertFails } = await openInteractions(t);
	await assertFails(/value for each target/, "fill-form", ref("Name"), "First", ref("Plan"));
	assert.deepEqual(await json("fill-form", ref("Name"), "Alice", "css=#plan", "Team", ref("Email"), "a@b.co"),
		{ tab: "t1", filled: 3 });
	await json("key", "End");
	await json("type", "m");
	const { elements }: PageSnapshot = await json("snapshot");
	assert.equal(elements.find(({ name }) => name === "Email")!.value, "a@b.com");
	assert.equal(elements.find(({ name }) => name === "Name")!.value, "Alice");
});

test("text for a field never appears in the output", async (t) => {
	const { cacheDir, ref, assertLog, assertFails } = await openInteractions(t);
	const secret = "-hunter2";

	const { stdout, stderr } = await runCli(cacheDir, "fill", "--", ref("Secret"), secret);
	assert.doesNotMatch(stdout + stderr, /hunter2/);
	await assertLog("length=8 trusted=true");
	for (const args of [
		["fill", ref("Secret"), secret],
		["fill-form", "--", ref("Secret"), secret, "invalid", secret],
		["fill", "--", secret, ref("Secret")],
		["type", "--", ref("Secret"), secret, "extra"],
		["fill", "--", ref("Plan"), secret],
		["fill", "--", ref("Date"), secret],
		["type", "--", ref("Later"), secret],
	]) {
		assert.doesNotMatch(await assertFails(/./, ...args), /hunter2/);
	}
	assert.doesNotMatch(await readFile(join(cacheDir, "runtime", "interactive.log"), "utf8"), /hunter2/);
});

test("the mouse reaches only the intended element", async (t) => {
	const { json, baseUrl, ref, assertLog, assertFails } = await openInteractions(t);

	await json("click", ref("Later"));
	await assertLog("clicked Later trusted=true");
	await assertFails(/2 elements match/, "click", "css=.twin");
	await assertFails(/is disabled/, "click", ref("Disabled"));
	await assertFails(/is covered by another element \(div#overlay\)/, "click", ref("Under"));
	await assertLog("clicked Later trusted=true");

	await json("hover", ref("Handle"));
	await assertLog("hovered trusted=true");
	await json("drag", ref("Handle"), ref("Drop"));
	await assertLog("released on drop");
	await json("drag", "css=#card", "css=#drop");
	await assertLog("dropped card");
	await json("click", "css=.twin:first-of-type");
	await assertLog("clicked Twin trusted=true");
	await json("click", "css=.twin:first-of-type", "--double");
	await assertLog("double click trusted=true");

	await json("fill", ref("Email"), "b@example.com");
	await json("click", ref("Accept terms"));
	const { elements }: PageSnapshot = await json("snapshot");
	assert.equal(elements.find(({ name }) => name === "Email")!.value, "b@example.com");
	assert.equal(elements.find(({ name }) => name === "Accept terms")!.checked, false);

	await json("open", `${baseUrl}/page.html`);
	await assertFails(/is no longer on the page/, "click", ref("Later"));
});

test("upload sets a hidden file control from a path of the caller", async (t) => {
	const { cacheDir, json, ref, assertLog, assertFails } = await openInteractions(t);
	const file = join(cacheDir, "photo.txt");
	await writeFile(file, "content");

	await json("upload", ref("Photo"), relative(process.cwd(), file));
	await json("wait", "--text", "photo.txt: content");
	await json("upload", "css=#file", file);
	await assertLog("photo.txt: content");
	await assertFails(/is not a file control/, "upload", ref("Name"), file);
	await assertFails(/Cannot read .*missing.txt \(ENOENT\)/, "upload", ref("Photo"), join(cacheDir, "missing.txt"));
	await assertFails(/is not a file\./, "upload", ref("Photo"), cacheDir);
});

test("wait follows later changes and fails after its timeout", async (t) => {
	const { json, baseUrl, ref, assertFails } = await openInteractions(t);
	const saved = `${baseUrl}/interactions.html?saved=1`;

	await assertFails(/Waited 500 ms for the text "All changes saved" to appear/,
		"wait", "--text", "All changes saved", "--timeout", "500");
	await json("click", ref("Later"));
	assert.deepEqual(await json("wait", "--text", "All changes saved"), { tab: "t1", url: saved });
	await assertFails(/to appear/, "wait", "--text", "all changes SAVED", "--timeout", "0");
	assert.equal((await json("wait", "--url", "saved=1")).url, saved);
	await json("wait", "--selector", "#message", "--timeout", "0");
	await assertFails(/Waited 0 ms/, "wait", "--text", "never", "--timeout", "0");
	await assertFails(/to disappear/, "wait", "--selector", "#message", "--gone", "--timeout", "500");
	await json("click", ref("Later"));
	await json("wait", "--selector", "#message", "--gone");
	await json("wait", "--text", "All changes saved", "--gone");
	await assertFails(/not a valid selector/, "wait", "--selector", "##");
	await json("wait", "--selector", "#email", "--gone"); // The form is cross-origin here.
	await json("open", `${baseUrl}/form.html`);
	for (const selector of ["#in-shadow", "#inner"]) {
		await json("wait", "--selector", selector);
		await assertFails(/to disappear/, "wait", "--selector", selector, "--gone", "--timeout", "0");
	}
});

test("no command or request evaluates JavaScript", async (t) => {
	const { cacheDir, assertFails } = await openInteractions(t);
	await assertFails(/unknown command 'eval'/, "eval", "document.title");
	const { error } = await serviceRequest(cacheDir, "interactive", "evaluate", { code: "document.title" });
	assert.equal(error?.message, "Unknown interactive method: evaluate");
});
