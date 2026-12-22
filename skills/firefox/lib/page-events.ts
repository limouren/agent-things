import type { Browser, Frame, Page } from "puppeteer-core";

/** Calls the function for each current and future tab. */
export async function watchPages(browser: Browser, watch: (page: Page) => void) {
	const watched = new WeakSet<Page>();
	// Targets are not useful here, because the target of a frame creates a second page object for its events.
	const watchNewPages = async () => {
		for (const page of await browser.pages()) {
			if (watched.has(page)) continue;
			watched.add(page);
			watch(page);
		}
	};
	// Puppeteer handles the next event of Firefox only after these listeners are set.
	browser.on("targetcreated", watchNewPages);
	await watchNewPages();
}

/** Calls the function for each current and future frame of a tab. */
export function watchFrames(page: Page, watch: (frame: Frame) => void) {
	page.frames().forEach(watch);
	page.on("frameattached", watch);
}
