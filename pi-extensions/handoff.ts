import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

const HANDOFF_MESSAGE_TYPE = "handoff";

interface HandoffDetails {
	sessionFile: string;
	sessionId: string;
	sessionName?: string;
	leafId?: string;
}

function buildHandoffContent(details: HandoffDetails): string {
	const lines = [
		"This session continues from an earlier Pi session. Earlier messages were not loaded into this context.",
		`Previous session file: ${details.sessionFile}`,
		`Previous session ID: ${details.sessionId}`,
	];
	if (details.sessionName) {
		lines.push(`Previous session name: ${details.sessionName}`);
	}
	if (details.leafId) {
		lines.push(`Active leaf entry ID: ${details.leafId}`);
	}
	lines.push(
		"Read or search the previous session JSONL file only when you need context that is not in the current conversation.",
	);
	return lines.join("\n");
}

export default function handoffExtension(pi: ExtensionAPI) {
	pi.registerMessageRenderer<HandoffDetails>(HANDOFF_MESSAGE_TYPE, (message, { expanded, outputPad }, theme) => {
		const details = message.details;
		const label = details?.sessionName || (details?.sessionFile ? basename(details.sessionFile) : "previous session");

		const lines = [`${theme.fg("accent", "Handoff")} ${theme.fg("muted", `from ${label}`)}`];
		if (expanded && details) {
			lines.push(theme.fg("dim", `  file: ${details.sessionFile}`));
			lines.push(theme.fg("dim", `  session: ${details.sessionId}`));
			if (details.leafId) {
				lines.push(theme.fg("dim", `  leaf: ${details.leafId}`));
			}
		}

		const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(lines.join("\n"), 0, 0));
		return box;
	});

	pi.registerCommand("handoff", {
		description: "Start a new session linked to the current session without replaying its history",
		handler: async (args, ctx) => {
			await ctx.waitForIdle();

			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile || !existsSync(sessionFile)) {
				ctx.ui.notify("Current session has no saved session file to hand off from.", "error");
				return;
			}

			const sessionId = ctx.sessionManager.getSessionId();
			const sessionName = ctx.sessionManager.getSessionName();
			const leafId = ctx.sessionManager.getLeafId() ?? undefined;
			const details: HandoffDetails = {
				sessionFile,
				sessionId,
				...(sessionName ? { sessionName } : {}),
				...(leafId ? { leafId } : {}),
			};
			const content = buildHandoffContent(details);
			const prompt = args.trim();

			const result = await ctx.newSession({
				parentSession: sessionFile,
				setup: async (sessionManager) => {
					sessionManager.appendCustomMessageEntry(HANDOFF_MESSAGE_TYPE, content, true, details);
				},
				withSession: async (replacementCtx) => {
					if (prompt) {
						await replacementCtx.sendUserMessage(prompt);
					} else {
						replacementCtx.ui.notify("New session linked to previous session.", "info");
					}
				},
			});

			if (result.cancelled) {
				ctx.ui.notify("Handoff cancelled.", "info");
			}
		},
	});
}
