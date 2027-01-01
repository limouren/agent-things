import { randomBytes } from "node:crypto";
import { type WriteStream, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BashOperations,
	type BashToolDetails,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionContext,
	createBashToolDefinition,
	createLocalBashOperations,
	formatSize,
	keyHint,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Box, Container, type SelectItem, SelectList, Text } from "@earendil-works/pi-tui";

const BG_MESSAGE_TYPE = "bg-job";
const BG_WIDGET_ID = "bg-jobs";
const MAX_MEMORY_BUFFER_BYTES = DEFAULT_MAX_BYTES * 2;
const LOG_PREVIEW_LINES = 30;

type BgJobStatus = "running" | "completed" | "failed" | "timed_out" | "killed";
type BgJobKillSource = "user" | "session_shutdown";

interface BackgroundBashToolDetails extends BashToolDetails {
	background: { jobId: number; status: "running"; startedAt: number };
}

interface BgJobMessageDetails {
	toolCallId: string;
	jobId: number;
	command: string;
	cwd: string;
	status: BgJobStatus;
	exitCode: number | null;
	durationMs: number;
	logPath?: string;
	logError?: string;
	outputText: string;
	outputLines: number;
	truncated: boolean;
	errorMessage?: string;
}

interface BgJob {
	toolCallId: string;
	id: number;
	command: string;
	cwd: string;
	startedAt: number;
	endedAt?: number;
	status: BgJobStatus;
	exitCode: number | null;
	errorMessage?: string;
	output: JobOutputBuffer;
	abortController: AbortController;
}

interface ForegroundRun {
	toolCallId: string;
	command: string;
	startedAt: number;
	detach: () => BgJob | undefined;
}

class JobOutputBuffer {
	private chunks: Buffer[] = [];
	private bufferedBytes = 0;
	private totalBytes = 0;
	private stream?: WriteStream;
	private logPath?: string;
	private logError?: string;
	private closed = false;

	push(chunk: Buffer): void {
		this.totalBytes += chunk.length;
		if (this.stream && !this.closed) {
			this.stream.write(chunk);
		}
		this.chunks.push(chunk);
		this.bufferedBytes += chunk.length;
		while (this.bufferedBytes > MAX_MEMORY_BUFFER_BYTES && this.chunks.length > 1) {
			const dropped = this.chunks.shift()!;
			this.bufferedBytes -= dropped.length;
		}
		if (this.bufferedBytes > MAX_MEMORY_BUFFER_BYTES && this.chunks.length === 1) {
			const only = this.chunks[0];
			this.chunks[0] = only.subarray(only.length - MAX_MEMORY_BUFFER_BYTES);
			this.bufferedBytes = this.chunks[0].length;
		}
	}

	promoteToFile(jobId: number): { path?: string; error?: string } {
		if (this.logPath || this.logError) {
			return { path: this.logPath, error: this.logError };
		}
		const path = join(tmpdir(), `pi-bg-${jobId}-${randomBytes(4).toString("hex")}.log`);
		try {
			const stream = createWriteStream(path, { mode: 0o600 });
			stream.on("error", (err) => {
				this.logError = err.message;
			});
			for (const chunk of this.chunks) {
				stream.write(chunk);
			}
			this.stream = stream;
			this.logPath = path;
			return { path };
		} catch (err) {
			this.logError = err instanceof Error ? err.message : String(err);
			return { error: this.logError };
		}
	}

	async close(): Promise<void> {
		if (!this.stream || this.closed) return;
		this.closed = true;
		const stream = this.stream;
		await new Promise<void>((resolve) => {
			stream.once("close", () => resolve());
			stream.once("error", () => resolve());
			stream.end();
		});
	}

	tailText(): string {
		if (this.chunks.length === 0) return "";
		return Buffer.concat(this.chunks).toString("utf8");
	}

	getTotalBytes(): number {
		return this.totalBytes;
	}

	getBufferedBytes(): number {
		return this.bufferedBytes;
	}

	getLogPath(): string | undefined {
		return this.logPath;
	}

	getLogError(): string | undefined {
		return this.logError;
	}
}

function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	if (totalSeconds < 1) return `${Math.max(0, Math.round(ms))}ms`;
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m ${seconds}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

function summarizeCommand(command: string, maxLength: number): string {
	const singleLine = command.replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxLength) return singleLine;
	return `${singleLine.slice(0, Math.max(1, maxLength - 1))}…`;
}

function parseJobId(raw: string): number | undefined {
	const normalized = raw.trim().replace(/^bg-/i, "");
	if (!/^\d+$/.test(normalized)) return undefined;
	const id = Number(normalized);
	return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function countLines(text: string): number {
	if (!text) return 0;
	return text.split("\n").length;
}

function formatStatusLabel(status: BgJobStatus, exitCode: number | null): string {
	if (status === "completed") return "completed (exit 0)";
	if (status === "failed") return exitCode !== null ? `failed (exit ${exitCode})` : "failed";
	if (status === "timed_out") return "timed out";
	return status;
}

function buildCompletionContent(details: BgJobMessageDetails): string {
	const duration = formatDuration(details.durationMs);
	const header = `Background job bg-${details.jobId} ${formatStatusLabel(details.status, details.exitCode)} in ${duration}.`;
	const lines = [header, `Command: ${details.command}`];
	if (details.logPath) {
		lines.push(`Output log: ${details.logPath}`);
	} else if (details.logError) {
		lines.push(`Output log unavailable: ${details.logError}`);
	}
	if (details.errorMessage) {
		lines.push(`Error: ${details.errorMessage}`);
	}
	if (details.outputText) {
		lines.push("", details.outputText);
		if (details.truncated) {
			const tailNote = details.logPath
				? `[Output truncated to trailing ${details.outputLines} lines. Full log: ${details.logPath}]`
				: `[Output truncated to trailing ${details.outputLines} lines.]`;
			lines.push("", tailNote);
		}
	} else {
		lines.push("", "(no output)");
	}
	return lines.join("\n");
}

function formatJobLogPreview(job: BgJob): string {
	const tail = job.output.tailText().trimEnd();
	const duration = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
	const header = `bg-${job.id} [${formatStatusLabel(job.status, job.exitCode)}, ${duration}] $ ${summarizeCommand(job.command, 80)}`;
	const logLine = job.output.getLogPath() ? `Log: ${job.output.getLogPath()}` : undefined;
	if (!tail) {
		return [header, logLine, "(no output yet)"].filter(Boolean).join("\n");
	}
	const allLines = tail.split("\n");
	const preview = allLines.slice(-LOG_PREVIEW_LINES).join("\n");
	const truncatedNote =
		allLines.length > LOG_PREVIEW_LINES
			? `... showing last ${LOG_PREVIEW_LINES} of ${allLines.length} buffered lines (${formatSize(job.output.getTotalBytes())} total)`
			: undefined;
	return [header, logLine, truncatedNote, preview].filter(Boolean).join("\n");
}

export default function bgExtension(pi: ExtensionAPI) {
	const baseTemplate = createBashToolDefinition(process.cwd());
	const localOpsCache = new Map<string, BashOperations>();
	const foregroundRuns = new Map<string, ForegroundRun>();
	const bgJobs = new Map<number, BgJob>();

	let nextJobId = 1;
	let uiContext: ExtensionContext | undefined;
	let widgetTimer: ReturnType<typeof setInterval> | undefined;
	let shuttingDown = false;

	const getLocalOps = (shellPath?: string): BashOperations => {
		const key = shellPath ?? "";
		let ops = localOpsCache.get(key);
		if (!ops) {
			ops = createLocalBashOperations(shellPath ? { shellPath } : undefined);
			localOpsCache.set(key, ops);
		}
		return ops;
	};

	const stopWidgetTimer = (): void => {
		if (!widgetTimer) return;
		clearInterval(widgetTimer);
		widgetTimer = undefined;
	};

	const refreshWidget = (): void => {
		if (!uiContext?.hasUI) return;
		const running = [...bgJobs.values()].filter((job) => job.status === "running");
		if (running.length === 0) {
			stopWidgetTimer();
			uiContext.ui.setWidget(BG_WIDGET_ID, undefined);
			return;
		}

		const now = Date.now();
		const theme = uiContext.ui.theme;
		const visible = running.slice(0, 4).map((job) => {
			const elapsed = formatDuration(now - job.startedAt);
			return (
				theme.fg("warning", `bg-${job.id}`) +
				theme.fg("dim", ":") +
				theme.fg("muted", ` ${summarizeCommand(job.command, 28)} (${elapsed})`)
			);
		});
		if (running.length > visible.length) {
			visible.push(theme.fg("muted", `+${running.length - visible.length}`));
		}

		uiContext.ui.setWidget(
			BG_WIDGET_ID,
			[theme.fg("dim", "bg: ") + visible.join(theme.fg("dim", " | "))],
			{ placement: "belowEditor" },
		);

		if (!widgetTimer) {
			widgetTimer = setInterval(refreshWidget, 1000);
			widgetTimer.unref();
		}
	};

	const finalizeBgJob = async (
		job: BgJob,
		outcome: { exitCode?: number | null; error?: unknown },
	): Promise<void> => {
		if (job.status !== "running") return;
		job.endedAt = Date.now();

		if (outcome.error !== undefined) {
			const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
			if (message.startsWith("timeout:")) {
				const seconds = message.slice("timeout:".length);
				job.status = "timed_out";
				job.errorMessage = `Command timed out after ${seconds} seconds`;
			} else {
				job.status = "failed";
				job.errorMessage = message;
			}
		} else {
			job.exitCode = outcome.exitCode ?? null;
			job.status = job.exitCode === 0 ? "completed" : "failed";
			if (job.exitCode === null) {
				job.errorMessage = "Command terminated without an exit code";
			}
		}

		await job.output.close();
		refreshWidget();

		if (shuttingDown) return;

		const rawTail = job.output.tailText();
		const truncation = truncateTail(rawTail, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
		const wasDroppedEarlier = job.output.getTotalBytes() > job.output.getBufferedBytes();
		const truncated = truncation.truncated || wasDroppedEarlier;

		const details: BgJobMessageDetails = {
			toolCallId: job.toolCallId,
			jobId: job.id,
			command: job.command,
			cwd: job.cwd,
			status: job.status,
			exitCode: job.exitCode,
			durationMs: job.endedAt - job.startedAt,
			logPath: job.output.getLogPath(),
			logError: job.output.getLogError(),
			outputText: truncation.content,
			outputLines: countLines(truncation.content),
			truncated,
			errorMessage: job.errorMessage,
		};

		pi.sendMessage(
			{
				customType: BG_MESSAGE_TYPE,
				content: buildCompletionContent(details),
				display: true,
				details,
			},
			{
				triggerTurn: true,
				deliverAs: "followUp",
			},
		);
	};

	const killJob = (job: BgJob, killedBy: BgJobKillSource): boolean => {
		if (job.status !== "running") return false;
		job.status = "killed";
		job.endedAt = Date.now();
		job.abortController.abort();
		if (killedBy === "user") {
			void job.output.close();
			refreshWidget();
		}
		pi.appendEntry(BG_MESSAGE_TYPE, {
			toolCallId: job.toolCallId,
			jobId: job.id,
			status: job.status,
			killedBy,
			durationMs: job.endedAt - job.startedAt,
		});
		return true;
	};

	const promptGuidelines = [
		...(baseTemplate.promptGuidelines ?? []),
		"When the user moves a running bash command to the background with /bg, do not poll or re-run it; wait for the automatic background job completion message.",
	];

	pi.registerTool({
		name: baseTemplate.name,
		label: baseTemplate.label,
		description: baseTemplate.description,
		promptSnippet: baseTemplate.promptSnippet,
		promptGuidelines,
		parameters: baseTemplate.parameters,
		outputSchema: baseTemplate.outputSchema,
		constrainedSampling: baseTemplate.constrainedSampling,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const settings = pi.getSettings();
			const shellPath = settings.shellPath;
			const commandPrefix = settings.shellCommandPrefix;
			const localOps = getLocalOps(shellPath);

			const outputBuffer = new JobOutputBuffer();
			const internalAbort = new AbortController();
			const startedAt = Date.now();
			let detached = false;
			let detachedJob: BgJob | undefined;

			const operations: BashOperations = {
				exec: (resolvedCommand, resolvedCwd, execOptions) =>
					new Promise((resolve, reject) => {
						const forwardAbort = () => {
							if (!detached) internalAbort.abort();
						};
						if (execOptions.signal) {
							if (execOptions.signal.aborted) forwardAbort();
							else execOptions.signal.addEventListener("abort", forwardAbort, { once: true });
						}

						const cleanupAbortListener = () => {
							execOptions.signal?.removeEventListener("abort", forwardAbort);
						};

						const detach = (): BgJob | undefined => {
							if (detached) return detachedJob;
							detached = true;
							cleanupAbortListener();
							foregroundRuns.delete(toolCallId);

							const id = nextJobId++;
							outputBuffer.promoteToFile(id);
							const job: BgJob = {
								toolCallId,
								id,
								command: params.command,
								cwd: resolvedCwd,
								startedAt,
								status: "running",
								exitCode: null,
								output: outputBuffer,
								abortController: internalAbort,
							};
							bgJobs.set(id, job);
							detachedJob = job;
							refreshWidget();

							// Unblock the foreground tool call immediately while the child keeps running.
							resolve({ exitCode: 0 });
							return job;
						};

						foregroundRuns.set(toolCallId, {
							toolCallId,
							command: params.command,
							startedAt,
							detach,
						});

						const realPromise = localOps.exec(resolvedCommand, resolvedCwd, {
							onData: (chunk) => {
								outputBuffer.push(chunk);
								if (!detached) {
									execOptions.onData(chunk);
								}
							},
							signal: internalAbort.signal,
							timeout: execOptions.timeout,
							env: execOptions.env,
						});

						realPromise.then(
							(result) => {
								cleanupAbortListener();
								foregroundRuns.delete(toolCallId);
								if (detached && detachedJob) {
									void finalizeBgJob(detachedJob, { exitCode: result.exitCode });
								} else {
									resolve(result);
								}
							},
							(error) => {
								cleanupAbortListener();
								foregroundRuns.delete(toolCallId);
								if (detached && detachedJob) {
									void finalizeBgJob(detachedJob, { error });
								} else {
									reject(error);
								}
							},
						);
					}),
			};

			const definition = createBashToolDefinition(ctx.cwd, {
				operations,
				commandPrefix,
				shellPath,
			});

			try {
				const result = await definition.execute(toolCallId, params, signal, onUpdate, ctx);
				if (detached && detachedJob) {
					const logPath = detachedJob.output.getLogPath();
					const logError = detachedJob.output.getLogError();
					const lines = [
						`Command moved to background as bg-${detachedJob.id} by the user.`,
						`Command: ${detachedJob.command}`,
					];
					if (logPath) lines.push(`Output log: ${logPath}`);
					else if (logError) lines.push(`Output log unavailable: ${logError}`);
					lines.push(
						"It is still running. Do not poll or re-run it; stop calling tools if you are waiting for it, and you will be notified automatically when it exits.",
					);
					const text = lines.join("\n");
					const details: BackgroundBashToolDetails = {
						background: { jobId: detachedJob.id, status: "running", startedAt: detachedJob.startedAt },
						...(logPath ? { fullOutputPath: logPath } : {}),
						...(logError ? { fullOutputError: logError } : {}),
					};
					return {
						content: [{ type: "text", text }],
						details,
						structuredContent: {
							output: text,
							truncated: false,
							...(logPath ? { full_output_path: logPath } : {}),
							...(logError ? { full_output_error: logError } : {}),
							exit_code: 0,
							wall_time_seconds: Math.round((Date.now() - startedAt) / 100) / 10,
						},
					};
				}
				return result;
			} finally {
				foregroundRuns.delete(toolCallId);
			}
		},
	});

	pi.registerMessageRenderer<BgJobMessageDetails>(BG_MESSAGE_TYPE, (message, options, theme) => {
		const { expanded, outputPad } = options;
		const details = message.details;
		if (!details) {
			const fallback = typeof message.content === "string" ? message.content : "";
			const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
			box.addChild(new Text(fallback, 0, 0));
			return box;
		}

		const statusColor =
			details.status === "completed" ? "success" : details.status === "killed" ? "warning" : "error";
		const statusText = formatStatusLabel(details.status, details.exitCode);
		const duration = formatDuration(details.durationMs);
		const header =
			theme.fg(statusColor, theme.bold(`bg-${details.jobId} ${statusText}`)) +
			theme.fg("dim", ` (${duration})  `) +
			theme.fg("muted", `$ ${summarizeCommand(details.command, 72)}`);

		const lines = [header];
		if (!expanded) {
			const hintParts: string[] = [];
			if (details.outputLines > 0) {
				hintParts.push(`${details.outputLines} ${details.outputLines === 1 ? "line" : "lines"}`);
			} else if (details.errorMessage) {
				hintParts.push(details.errorMessage);
			} else {
				hintParts.push("no output");
			}
			hintParts.push(options.keyHint("app.tools.expand", "to expand"));
			lines.push(theme.fg("dim", `  ${hintParts.join(" · ")}`));
		} else {
			lines.push(theme.fg("dim", `  cwd: ${details.cwd}`));
			if (details.logPath) {
				lines.push(theme.fg("dim", `  log: ${details.logPath}`));
			}
			if (details.errorMessage) {
				lines.push(theme.fg("error", `  error: ${details.errorMessage}`));
			}
			if (details.outputText) {
				lines.push("");
				lines.push(details.outputText);
				if (details.truncated) {
					lines.push(theme.fg("dim", "  [output truncated; see log file for full output]"));
				}
			}
		}

		const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(lines.join("\n"), 0, 0));
		return box;
	});

	pi.registerCommand("bg", {
		description: "Move running bash command(s) to background, or inspect/kill background jobs",
		getArgumentCompletions: (prefix): AutocompleteItem[] | null => {
			const trimmed = prefix.trimStart();
			const parts = trimmed.split(/\s+/);
			if (parts.length <= 1) {
				const commands: AutocompleteItem[] = [
					{ value: "list", label: "list", description: "List background jobs" },
					{ value: "logs ", label: "logs <id>", description: "Show recent output for a job" },
					{ value: "kill ", label: "kill <id|all>", description: "Kill a running background job" },
					{ value: "clear", label: "clear", description: "Remove finished jobs from the list" },
				];
				return commands.filter((item) => item.value.startsWith(trimmed));
			}
			const sub = parts[0];
			const argPrefix = parts[1] ?? "";
			if (sub === "logs" || sub === "kill") {
				const candidates = [...bgJobs.values()].filter((job) => sub === "logs" || job.status === "running");
				const items: AutocompleteItem[] = candidates.map((job) => ({
					value: `${sub} bg-${job.id}`,
					label: `bg-${job.id}`,
					description: `${job.status} · ${summarizeCommand(job.command, 48)}`,
				}));
				if (sub === "kill" && candidates.length > 1) {
					items.unshift({ value: "kill all", label: "all", description: "Kill all running background jobs" });
				}
				return items.filter((item) => item.label.startsWith(argPrefix) || item.value.startsWith(trimmed));
			}
			return null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const [subcommand, ...rest] = trimmed ? trimmed.split(/\s+/) : [];

			if (!subcommand) {
				if (foregroundRuns.size > 0) {
					const detachedJobs: BgJob[] = [];
					for (const run of [...foregroundRuns.values()]) {
						const job = run.detach();
						if (job) detachedJobs.push(job);
					}
					if (detachedJobs.length === 1) {
						const [job] = detachedJobs;
						ctx.ui.notify(`Backgrounded bg-${job.id}: ${summarizeCommand(job.command, 60)}`, "info");
					} else if (detachedJobs.length > 1) {
						const labels = detachedJobs.map((job) => `bg-${job.id}`).join(", ");
						ctx.ui.notify(`Backgrounded ${labels}`, "info");
					}
					return;
				}

				const jobs = [...bgJobs.values()].sort((a, b) => {
					if (a.status === "running" && b.status !== "running") return -1;
					if (a.status !== "running" && b.status === "running") return 1;
					return b.id - a.id;
				});
				if (jobs.length === 0) {
					ctx.ui.notify("No running bash commands or background jobs", "info");
					return;
				}

				if (!ctx.hasUI) {
					const lines = jobs.map((job) => {
						const duration = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
						return `bg-${job.id}  ${formatStatusLabel(job.status, job.exitCode)}  ${duration}  ${summarizeCommand(job.command, 60)}`;
					});
					ctx.ui.notify(lines.join("\n"), "info");
					return;
				}

				const items: SelectItem[] = jobs.map((job) => {
					const duration = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
					return {
						value: String(job.id),
						label: `bg-${job.id}  ${formatStatusLabel(job.status, job.exitCode)}  ${duration}  ${summarizeCommand(job.command, 56)}`,
					};
				});

				const selected = await ctx.ui.custom<string | undefined>((customTui, theme, _keybindings, done) => {
					const list = new SelectList(items, Math.min(items.length, 10), {
						selectedPrefix: (text) => theme.fg("accent", text),
						selectedText: (text) => theme.fg("accent", text),
						description: (text) => theme.fg("muted", text),
						scrollInfo: (text) => theme.fg("dim", text),
						noMatch: (text) => theme.fg("warning", text),
					});
					list.onSelect = (item) => done(item.value);
					list.onCancel = () => done(undefined);

					const container = new Container();
					container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
					container.addChild(new Text(theme.fg("accent", theme.bold("Background jobs")), 1, 0));
					container.addChild(list);
					container.addChild(
						new Text(
							theme.fg(
								"dim",
								`${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", "cancel")}`,
							),
							1,
							0,
						),
					);
					container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));

					return {
						render: (width) => container.render(width),
						invalidate: () => container.invalidate(),
						handleInput: (data) => {
							list.handleInput(data);
							customTui.requestRender();
						},
					};
				});
				if (!selected) return;

				const job = bgJobs.get(Number(selected));
				if (!job) return;

				if (job.status === "running") {
					const action = await ctx.ui.select(`bg-${job.id}: ${summarizeCommand(job.command, 60)}`, [
						"Show recent output",
						"Kill job",
					]);
					if (action === "Kill job") {
						if (killJob(job, "user")) ctx.ui.notify(`Killed bg-${job.id}`, "info");
					} else if (action === "Show recent output") {
						ctx.ui.notify(formatJobLogPreview(job), "info");
					}
				} else {
					ctx.ui.notify(formatJobLogPreview(job), "info");
				}
				return;
			}

			if (subcommand === "list") {
				if (bgJobs.size === 0) {
					ctx.ui.notify("No background jobs", "info");
					return;
				}
				const lines = [...bgJobs.values()]
					.sort((a, b) => b.id - a.id)
					.map((job) => {
						const duration = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
						const log = job.output.getLogPath() ? ` (${job.output.getLogPath()})` : "";
						return `bg-${job.id}  ${formatStatusLabel(job.status, job.exitCode)}  ${duration}  ${summarizeCommand(job.command, 56)}${log}`;
					});
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (subcommand === "logs") {
				const rawId = rest[0];
				const id = rawId ? parseJobId(rawId) : undefined;
				if (!id) {
					ctx.ui.notify("Usage: /bg logs <id>", "warning");
					return;
				}
				const job = bgJobs.get(id);
				if (!job) {
					ctx.ui.notify(`Unknown background job: bg-${id}`, "error");
					return;
				}
				ctx.ui.notify(formatJobLogPreview(job), "info");
				return;
			}

			if (subcommand === "kill") {
				const target = rest[0];
				if (!target) {
					ctx.ui.notify("Usage: /bg kill <id|all>", "warning");
					return;
				}
				if (target.toLowerCase() === "all") {
					const killed: number[] = [];
					for (const job of bgJobs.values()) {
						if (killJob(job, "user")) killed.push(job.id);
					}
					if (killed.length === 0) {
						ctx.ui.notify("No running background jobs to kill", "info");
					} else {
						ctx.ui.notify(`Killed ${killed.map((id) => `bg-${id}`).join(", ")}`, "info");
					}
					return;
				}
				const id = parseJobId(target);
				if (!id) {
					ctx.ui.notify("Usage: /bg kill <id|all>", "warning");
					return;
				}
				const job = bgJobs.get(id);
				if (!job) {
					ctx.ui.notify(`Unknown background job: bg-${id}`, "error");
					return;
				}
				if (!killJob(job, "user")) {
					ctx.ui.notify(`bg-${id} is already ${job.status}`, "info");
					return;
				}
				ctx.ui.notify(`Killed bg-${id}`, "info");
				return;
			}

			if (subcommand === "clear") {
				let removed = 0;
				for (const [id, job] of bgJobs.entries()) {
					if (job.status !== "running") {
						bgJobs.delete(id);
						removed++;
					}
				}
				ctx.ui.notify(
					removed > 0 ? `Cleared ${removed} finished background ${removed === 1 ? "job" : "jobs"}` : "No finished jobs to clear",
					"info",
				);
				return;
			}

			ctx.ui.notify("Usage: /bg [list | logs <id> | kill <id|all> | clear]", "warning");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		shuttingDown = false;
		uiContext = ctx;
		refreshWidget();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		shuttingDown = true;
		stopWidgetTimer();
		if (ctx.hasUI) ctx.ui.setWidget(BG_WIDGET_ID, undefined);
		uiContext = undefined;

		foregroundRuns.clear();
		const closures: Promise<void>[] = [];
		for (const job of bgJobs.values()) {
			killJob(job, "session_shutdown");
			closures.push(job.output.close());
		}
		bgJobs.clear();
		await Promise.allSettled(closures);
	});
}
