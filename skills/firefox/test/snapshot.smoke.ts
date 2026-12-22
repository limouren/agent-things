import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { PageSnapshot } from "../lib/protocol.ts";
import { runCli, runScript, startBrowsing } from "./support.ts";

function refOf({ elements }: PageSnapshot, name: string) {
	const element = elements.find((candidate) => candidate.name === name);
	assert.ok(element, `The snapshot has no element named ${name}`);
	return element.ref;
}

test("a snapshot shows visible controls and their state, but no passwords", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	await json("open", `${baseUrl}/form.html`);

	const { stdout } = await runCli(cacheDir, "snapshot", "--limit", "15");
	const lines = stdout.trimEnd().split("\n").slice(4).map((line) => line.replace(/e\d+ /, ""));
	assert.deepEqual(lines, [
		'heading "Create account" level=1',
		'textbox "Email" type="email" value="a@example.com" required',
		'textbox "Password" type="password" filled',
		'textbox "PIN" filled',
		'checkbox "Accept terms" checked',
		'combobox "Plan" value="Team" options=["Free","Team"]',
		'label "Add photo"',
		'file "Add photo" hidden',
		'button "Save" disabled',
		'text "Status: draft"',
		'clickable "Tile"',
		'button "In shadow"',
		'iframe "Details"',
		'  button "Inside frame"',
		'text "Item"',
		"… Truncated after 15 elements. Use --selector to read one part, or increase --limit.",
	]);
	assert.doesNotMatch((await runCli(cacheDir, "snapshot", "--json")).stdout, /hunter2/);

	const form: PageSnapshot = await json("snapshot", "--selector", "#account");
	assert.equal(form.truncated, false);
	assert.deepEqual([form.elements[0].name, form.elements.at(-1)!.name], ["Email", "Save"]);
});

test("a reference stays with its element and never moves to another one", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	const page = `${baseUrl}/form.html`;
	const evaluate = async (code: string) => {
		const { exitCode, stderr } = await runScript(cacheDir, "firefox-eval.js", code);
		assert.equal(exitCode, 0, stderr);
	};
	const assertRejected = async (ref: string, message: RegExp) => {
		const { exitCode, stderr } = await runCli(cacheDir, "screenshot", "--ref", ref);
		assert.equal(exitCode, 1);
		assert.match(stderr, message);
	};
	const stale = /is no longer on the page/;
	await json("open", page);

	const first: PageSnapshot = await json("snapshot");
	await evaluate('document.body.prepend(document.createElement("button"))');
	const second: PageSnapshot = await json("snapshot");
	assert.notEqual(second.elements[0].ref, first.elements[0].ref);
	for (const name of ["Create account", "Email", "In shadow", "Inside frame"]) {
		assert.equal(refOf(second, name), refOf(first, name));
	}

	const { path } = await json("screenshot", "--ref", refOf(first, "Tile"));
	const png = await readFile(path);
	assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [60, 40]);
	await json("screenshot", "--ref", refOf(first, "In shadow"));
	await json("screenshot", "--ref", refOf(first, "Inside frame"));

	await evaluate('(() => { const old = document.getElementById("tile"); old.replaceWith(old.cloneNode(true)); })()');
	await assertRejected(refOf(first, "Tile"), stale);
	assert.notEqual(refOf(await json("snapshot"), "Tile"), refOf(first, "Tile"));

	await json("open", page, "--new");
	await assertRejected(refOf(first, "Email"), /This tab has no element/);
	await json("screenshot", "--tab", "t1", "--ref", refOf(first, "Email"));
	await json("tabs", "select", "t1");

	await json("open", `${baseUrl}/page.html`);
	await assertRejected(refOf(first, "Email"), stale);
	await assertRejected(refOf(first, "Inside frame"), stale);
	await json("open", page);
	await assertRejected(refOf(first, "Email"), stale);
});

test("pick fails at once in a headless session", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	await json("open", `${baseUrl}/form.html`);

	const { exitCode, stderr } = await runCli(cacheDir, "pick", "Choose");
	assert.equal(exitCode, 1);
	assert.match(stderr, /this session is headless/);
	assert.equal((await json("snapshot")).title, "Form");
});
