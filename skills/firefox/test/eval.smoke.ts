import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PageSnapshot } from "../lib/protocol.ts";
import { runCli, startBrowsing } from "./support.ts";

test("eval awaits functions in the selected realm and resolves element references in their own frame", async (t) => {
	const { cacheDir, json, baseUrl } = await startBrowsing(t);
	await json("open", `${baseUrl}/form.html`);
	const { elements }: PageSnapshot = await json("snapshot");
	const ref = (name: string) => elements.find((entry) => entry.name === name)!.ref;
	const args = ["--ref", ref("Email"), "--ref", ref("Save")];
	assert.deepEqual(await json("eval", "async (a, b) => [a.id, b.disabled]", ...args), ["email", true]);
	const inner = ref("Inside frame");
	assert.equal(await json("eval", "(el) => el.ownerDocument === document", "--ref", inner), true);
	const mixed = await runCli(cacheDir, "eval", "() => 1", ...args, "--ref", inner);
	assert.match(mixed.stderr, /same frame/);
	await json("open", "about:blank", "--new");
	const sandbox = ["--sandbox", "inspect", "--tab", "t1"];
	assert.equal(await json("eval", "() => window.count = 7", ...sandbox), 7);
	assert.equal(await json("eval", "() => window.count + 1", ...sandbox), 8);
	assert.equal(await json("eval", "() => typeof window.count", "--tab", "t1"), "undefined");
	assert.equal(await json("eval", "() => document.title", "--tab", "t1"), "Form");
	assert.equal(await json("eval", "() => document.title"), "");
});

test("eval validates options before execution, times out and saves JSON without overwriting", async (t) => {
	const { cacheDir, json } = await startBrowsing(t);
	const fail = async (...args: string[]) => {
		const { exitCode, stderr } = await runCli(cacheDir, "eval", ...args);
		assert.equal(exitCode, 1);
		return stderr;
	};
	assert.match(await fail("document.title"), /function/);
	assert.match(await fail(`() => '${"x".repeat(16_384)}'`), /16384/);
	assert.match(await fail("() => window.ran = true", "--preview", "5"), /requires --save-to/);
	assert.equal(await json("eval", "() => Boolean(window.ran)"), false);
	assert.match(await fail("() => { throw new Error('fixture failure') }"), /fixture failure/);
	assert.match(await fail("() => new Promise(() => {})", "--timeout", "100"), /timed out/i);
	const path = join(cacheDir, "out.json");
	const saved = await json("eval", "() => ({answer: 42})", "--save-to", path, "--preview", "6");
	assert.match(await fail("() => 1", "--save-to", path), /EEXIST/);
	const contents = await readFile(path, "utf8");
	assert.deepEqual(JSON.parse(contents), { answer: 42 });
	assert.deepEqual(saved, { path, bytes: Buffer.byteLength(contents), preview: contents.slice(0, 6) });
});
