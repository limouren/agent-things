import { FirefoxError } from "./ipc.ts";

/** Returns the normalized URL. Navigate only to this value, because it is the one that was checked. */
export function parsePageUrl(value: string) {
	const url = URL.parse(value);
	if (!url) throw new FirefoxError("Use a complete URL, for example https://example.com.");
	// Check the parsed protocol, because the parser ignores letter case, outer spaces and inner line breaks.
	if (url.protocol === "javascript:") throw new FirefoxError("javascript: URLs are not allowed.");
	return url.href;
}
