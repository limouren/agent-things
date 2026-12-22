import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import { type Page, TimeoutError } from "puppeteer-core";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { parsePageUrl } from "./page-url.ts";
import type { PageContent } from "./protocol.ts";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
turndown.use(gfm);
turndown.addRule("removeEmptyLinks", {
	filter: (node) => node.nodeName === "A" && /^\s*(\[\s*\])?\s*$/.test(node.textContent ?? ""),
	replacement: () => "",
});

function htmlToMarkdown(html: string) {
	const { document } = new JSDOM(html).window;
	// Turndown fences only a <pre> that starts with <code>, and escapes the text of any other <pre>.
	for (const pre of document.querySelectorAll("pre")) {
		if (pre.firstChild?.nodeName === "CODE") continue;
		const code = document.createElement("code");
		code.textContent = pre.textContent;
		pre.replaceChildren(code);
	}
	return turndown.turndown(document.body);
}

function fallbackMarkdown(document: Document) {
	document.querySelectorAll("script, style, noscript, template").forEach((element) => element.remove());
	const wholePage = document.body?.innerHTML ?? "";
	document.querySelectorAll("nav, header, footer, aside").forEach((element) => element.remove());
	const main = document.querySelector("main, article, [role='main'], .content, #content");
	for (const html of [main?.innerHTML, document.body?.innerHTML, wholePage]) {
		const markdown = html && htmlToMarkdown(html);
		if (markdown) return markdown;
	}
	return "";
}

/** Reads the current DOM of the page. `content` is empty if the page has no readable content. */
export async function extractContent(page: Page): Promise<PageContent> {
	const outerHTML = await page.evaluate(() => document.documentElement.outerHTML);
	const url = page.url();
	const parse = () => new JSDOM(outerHTML, { url }).window.document;

	const dom = parse();
	const { title } = dom;
	const article = new Readability(dom).parse();
	const content = article?.content ? htmlToMarkdown(article.content) : "";
	return { url, title: article?.title || title || null, content: content || fallbackMarkdown(parse()) };
}

export async function loadAndExtractContent(page: Page, url: string) {
	await page.goto(parsePageUrl(url), { waitUntil: "domcontentloaded", timeout: 20_000 });
	try {
		await page.waitForNetworkIdle({ idleTime: 500, timeout: 5_000 });
	} catch (error) {
		// Some pages never stop loading, but their content is usually ready by now.
		if (!(error instanceof TimeoutError)) throw error;
	}
	return extractContent(page);
}
