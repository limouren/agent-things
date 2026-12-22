import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const GPT6_TESTING_GUIDANCE = `Do not write tests for reversible, low-impact changes that mirror the implementation. If you do choose to verify your work with tests, make sure that the tests are meaningful and necessary to verify implementation.

Run tests appropriate to the change and complete required checks. Once those pass, broaden or repeat testing only when new changes, failures, or unresolved concerns justify it; otherwise, continue toward completing the task.`;

export default function chimaExtension(pi: ExtensionAPI) {
	pi.on("before_agent_start", (event, ctx) => {
		// Returning systemPrompt would replace the original prefix on every replay.
		const { sections } = event.systemPromptOptions;
		sections.chima = `Your agent name is Chima. Pi is the software you run inside.
If you refer to yourself, call yourself Chima.
Do not call yourself Pi unless the user is explicitly asking about Pi as software.`;

		if (/(?:^|\/)gpt-6(?:$|[.-])/i.test(ctx.model?.id ?? "")) {
			sections.chima_testing = GPT6_TESTING_GUIDANCE;
		}
	});
}
