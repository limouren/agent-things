import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { takeSnapshot } from "../lib/snapshot.ts";
import { ElementTargets } from "../lib/targets.ts";
import { openTestPage, serveFixtures } from "./support.ts";

test("a long-lived tab keeps references only for elements that can still be used", async (t) => {
	const page = await openTestPage(t);
	const baseUrl = await serveFixtures(t);
	const targets = new ElementTargets();
	const snapshot = async (target = page) => {
		await targets.pruneIfLarge(target);
		return (await takeSnapshot(target, targets, { scope: undefined, limit: 1000 })).elements;
	};
	const waitForCount = async (expected: number) => {
		const deadline = Date.now() + 5_000;
		while (targets.countFor(page) !== expected && Date.now() < deadline) await sleep(20);
		assert.equal(targets.countFor(page), expected);
	};
	const stale = /is no longer on the page/;
	await page.goto(`${baseUrl}/form.html`);

	const first = await snapshot();
	const heading = first[0].ref;
	const inFrame = first.find(({ name }) => name === "Inside frame")!.ref;
	await page.evaluate(() => {
		history.pushState(null, "", "?route=1");
		location.hash = "section";
	});
	assert.deepEqual((await snapshot()).map(({ ref }) => ref), first.map(({ ref }) => ref));

	await page.evaluate(() => document.getElementsByTagName("iframe")[0].remove());
	await waitForCount(first.length - 1);
	await assert.rejects(targets.resolve(page, { ref: inFrame }), stale);

	const counts = [];
	for (let route = 0; route < 12; route += 1) {
		await page.evaluate(() => {
			document.getElementById("many")!.innerHTML = "<li>Item</li>".repeat(300);
		});
		await snapshot();
		counts.push(targets.countFor(page));
	}
	assert.ok(Math.max(...counts) < 1_400, `Reference counts: ${counts}`);
	await targets.resolve(page, { ref: heading });
	await assert.rejects(targets.resolve(page, { ref: first.at(-1)!.ref }), stale);

	const other = await page.browser().newPage();
	await other.goto(`${baseUrl}/page.html`);
	const [{ ref: otherRef }] = await snapshot(other);
	await assert.rejects(targets.resolve(page, { ref: otherRef }), /This tab has no element/);
	await other.close();
	assert.equal(targets.countFor(other), 0);

	await page.goto(`${baseUrl}/page.html`);
	await waitForCount(0);
	await assert.rejects(targets.resolve(page, { ref: heading }), stale);
	await assert.rejects(targets.resolve(page, { ref: "e999999" }), /This tab has no element/);
});
