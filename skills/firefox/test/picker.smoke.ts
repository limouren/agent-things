import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Page } from "puppeteer-core";
import { launchFirefox, stopFirefox } from "../lib/browser-runtime.ts";
import { prepareProfile } from "../lib/firefox.ts";
import { pickElements } from "../lib/picker.ts";
import { serveFixtures } from "./support.ts";

const BANNER = "Choose (";

function bannerIsShown(page: Page) {
	return page.evaluate((text) => document.body.textContent!.includes(text), BANNER);
}

// The service refuses to pick in a headless Firefox, so this test gives simulated input to the picker itself.
test("the picker returns elements and leaves nothing behind", async (t) => {
	const profileDir = await mkdtemp(join(tmpdir(), "ff-"));
	await prepareProfile(profileDir, { type: "clean" });
	const { browser, proc } = await launchFirefox({ headless: true, profileDir });
	t.after(async () => {
		await stopFirefox({ browser, proc });
		await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	const baseUrl = await serveFixtures(t);
	const page = await browser.newPage();
	await page.goto(`${baseUrl}/form.html`);

	const startPicking = async ({ timeoutMs = 20_000, signal = new AbortController().signal } = {}) => {
		const picking = pickElements(page, { message: "Choose", timeoutMs, signal });
		picking.catch(() => {});
		await page.waitForFunction((text) => document.body.textContent!.includes(text), {}, BANNER);
		return { picking };
	};
	const pointIn = async (id: string) => page.evaluate((elementId) => {
		const { x, y, width, height } = document.getElementById(elementId)!.getBoundingClientRect();
		// Near the right edge, the form has no child that covers it.
		return [x + width - 5, y + height / 2] as const;
	}, id);

	const single = await startPicking();
	await page.evaluate(() => document.getElementById("tile")!.click());
	await page.mouse.click(...await pointIn("account"));
	const [form] = (await single.picking)!;
	assert.equal(form.element.id, "account");
	assert.doesNotMatch(JSON.stringify(form), /hunter2/);

	const several = await startPicking();
	await page.keyboard.down("Control");
	await page.mouse.click(...await pointIn("tile"));
	await page.mouse.click(...await pointIn("email"));
	await page.keyboard.up("Control");
	await page.keyboard.press("Enter");
	assert.deepEqual((await several.picking)!.map(({ element }) => element.id), ["tile", "email"]);
	assert.equal(await page.evaluate(() => document.getElementById("tile")!.style.outline), "");

	const cancelled = await startPicking();
	await page.keyboard.press("Escape");
	assert.equal(await cancelled.picking, null);

	const late = await startPicking({ timeoutMs: 1_000 });
	await assert.rejects(late.picking, /did not pick an element within 1 seconds/);
	assert.equal(await bannerIsShown(page), false);

	const client = new AbortController();
	const abandoned = await startPicking({ signal: client.signal });
	client.abort();
	await assert.rejects(abandoned.picking, /pick command ended/);
	assert.equal(await bannerIsShown(page), false);

	const navigated = await startPicking();
	await page.goto(`${baseUrl}/form.html#many`);
	assert.equal(await bannerIsShown(page), true);
	await page.goto(`${baseUrl}/page.html`);
	await assert.rejects(navigated.picking, /The page changed/);
	// Firefox restores the earlier document without a load event, so page.goBack() would not return.
	await page.evaluate(() => history.back());
	await page.waitForFunction(() => document.title === "Form");
	assert.equal(await bannerIsShown(page), false);
});
