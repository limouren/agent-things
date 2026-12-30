import type { Page } from "puppeteer-core";
import { bidiConnection } from "./isolated-page.ts";
import { isSecretProperty, REDACTED, redactUrls, truncate } from "./redaction.ts";

const INLINE_LIMIT = 50_000;

type Bytes = { type: "string" | "base64"; value: string };

async function fetchBody(page: Page, request: string, dataType: "request" | "response") {
	try {
		const reply = await bidiConnection(page.browser()).send("network.getData", { request, dataType }, 5_000);
		return (reply as { result: { bytes: Bytes } }).result.bytes;
	} catch (error) {
		if (error instanceof Error && /no such network data|no such request|unknown command|unsupported operation|timed out/i.test(error.message)) {
			return undefined;
		}
		throw error;
	}
}

function redactBody(text: string, mime: string, sensitive: boolean) {
	if (mime === "application/x-www-form-urlencoded") {
		const params = new URLSearchParams(text);
		const clean = new URLSearchParams();
		for (const [key, value] of params) clean.append(key, isSecretProperty(key) ? REDACTED : redactUrls(value));
		return clean.toString();
	}
	if (mime.endsWith("json") || /^\s*(?:\[|\{)/.test(text)) {
		try {
			let changed = false;
			const parsed = JSON.parse(text, (key, value) => {
				const clean = isSecretProperty(key) ? REDACTED : typeof value === "string" ? redactUrls(value) : value;
				if (clean !== value) changed = true;
				return clean;
			});
			return changed ? JSON.stringify(parsed) : text;
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			if (mime.endsWith("json")) return REDACTED;
		}
	}
	// Unstructured uploads to URLs containing credentials cannot be reliably scrubbed.
	return sensitive ? REDACTED : redactUrls(text);
}

export async function readBody(
	page: Page,
	request: string,
	dataType: "request" | "response",
	contentType: string | undefined,
	{ full, sensitive }: { full: boolean; sensitive: boolean },
): Promise<{ body: string; encoding?: "base64" }> {
	const mime = contentType?.split(";", 1)[0].trim().toLowerCase() ?? "";
	if (mime.startsWith("multipart/")) return { body: REDACTED };
	const bytes = await fetchBody(page, request, dataType);
	if (!bytes) return { body: "<body not available from Firefox>" };
	const binary = /^(?:image\/(?!svg)|audio\/|video\/|font\/|application\/(?:octet-stream|pdf|zip|wasm))/.test(mime);
	if (bytes.type === "base64" || binary) {
		const data = Buffer.from(bytes.value, bytes.type === "base64" ? "base64" : "utf8");
		if (sensitive) return { body: REDACTED };
		if (full) return { body: data.toString("base64"), encoding: "base64" };
		return { body: `<binary data (${data.length} bytes); use --save-to for the full body>` };
	}
	const text = redactBody(bytes.value, mime, sensitive);
	return { body: full ? text : truncate(text, INLINE_LIMIT) };
}
