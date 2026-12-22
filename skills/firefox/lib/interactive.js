async function evaluate(page, code) {
	return page.evaluate((source) => {
		const AsyncFunction = (async () => {}).constructor;
		return new AsyncFunction(`return (${source})`)();
	}, code);
}

export async function handleInteractiveRequest(browsing, method, params) {
	const page = await browsing.targetPage();
	switch (method) {
		case "evaluate":
			return evaluate(page, params.code);
		case "upload": {
			const [chooser] = await Promise.all([
				page.waitForFileChooser({ timeout: 10_000 }),
				page.evaluate(() => {
					const control = [...document.querySelectorAll("a, span, button, label")]
						.find((element) => element.textContent.trim() === "Upload Files");
					if (control) return control.click();
					const input = document.querySelector("input[type=file]");
					if (!input) throw new Error("No file upload control found");
					input.click();
				}),
			]);
			await chooser.accept([params.path]);
			return { path: params.path };
		}
		default:
			throw new Error(`Unknown interactive method: ${method}`);
	}
}
