import assert from "node:assert/strict";
import { test } from "node:test";
import { redactUrl, redactUrls } from "../lib/redaction.ts";

test("URLs lose credentials and secret parameters, and keep the rest", () => {
	const cases = {
		"https://user:p%40ss@example.com/a?page=2": "https://(redacted)@example.com/a?page=2",
		"https://token@example.com/": "https://(redacted)@example.com/",
		"https://example.com/cb?code=abc&state=1#access_token=xyz&id=3":
			"https://example.com/cb?code=(redacted)&state=1#access_token=(redacted)&id=3",
		"GET \"https://a:b@example.com/?X-Amz-Signature=abc\" failed for me@example.com":
			"GET \"https://(redacted)@example.com/?X-Amz-Signature=(redacted)\" failed for me@example.com",
		"https://example.com/@user?q=token&author=me": "https://example.com/@user?q=token&author=me",
		"Blocked data:image/png;base64,c2VjcmV0 at \"data:,secret\"; data: none, sorry":
			"Blocked data:image/png,(redacted) at \"data:,(redacted)\"; data: none, sorry",
	};
	for (const [text, expected] of Object.entries(cases)) assert.equal(redactUrls(text), expected);
});

test("a data: URL keeps only its media type", () => {
	const cases = {
		"data:,secret": "data:,(redacted)",
		"DATA:text/html;charset=utf-8,<p title='secret'>secret text</p>": "data:text/html,(redacted)",
		"data:secret without a comma": "data:,(redacted)",
		"https://user:pass@example.com/": "https://(redacted)@example.com/",
	};
	for (const [url, expected] of Object.entries(cases)) assert.equal(redactUrl(url), expected);
});
