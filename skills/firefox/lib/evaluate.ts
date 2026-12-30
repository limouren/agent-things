import type { Page } from "puppeteer-core";
import { FirefoxError } from "./ipc.ts";
import { bidiConnection, frameId, handleNode, type LogValue, plainValue } from "./isolated-page.ts";
import type { BrowsingMethods } from "./protocol.ts";
import { cleanText } from "./redaction.ts";
import type { ElementTargets } from "./targets.ts";

type ScriptResult =
	| { type: "success"; result: LogValue }
	| { type: "exception"; exceptionDetails: { text: string } };

export async function evaluateFunction(
	page: Page,
	targets: ElementTargets,
	{ fn, refs, sandbox, timeoutMs }: BrowsingMethods["evaluate"]["params"],
) {
	if (typeof fn !== "string" || !/^\s*(?:async\s*)?(?:function\b|\()/.test(fn)) {
		throw new FirefoxError("Pass a JavaScript function, for example '() => document.title'.");
	}
	if (fn.length > 16_384) throw new FirefoxError("Use a function of at most 16384 characters.");
	if (sandbox !== undefined && !sandbox.trim()) throw new FirefoxError("Use a nonempty sandbox name.");
	const elements = await Promise.all(refs.map((ref) => targets.resolve(page, { ref })));
	const frame = elements[0]?.frame ?? page.mainFrame();
	if (elements.some((element) => element.frame !== frame)) {
		throw new FirefoxError("All references must belong to the same frame.");
	}
	// Keep user sandboxes separate from the isolated realm used for trusted CLI operations.
	const target = { context: frameId(frame), sandbox: sandbox === undefined ? undefined : `firefox-cli:${sandbox}` };
	const { result } = await bidiConnection(page.browser()).send("script.callFunction", {
		target,
		functionDeclaration: fn,
		arguments: elements.map(handleNode),
		awaitPromise: true,
		serializationOptions: { maxObjectDepth: 64, maxDomDepth: 0 },
	}, timeoutMs) as { result: ScriptResult };
	if (result.type === "exception") throw new FirefoxError(`Script failed: ${cleanText(result.exceptionDetails.text)}`);
	return plainValue(result.result, 64);
}
