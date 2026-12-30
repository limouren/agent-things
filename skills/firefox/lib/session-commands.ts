import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Command, InvalidArgumentError, Option } from "commander";
import {
	ensureFirefox,
	FirefoxError,
	FirefoxUnavailableError,
	pingFirefox,
	request,
	waitForExit,
} from "./ipc.ts";
import { printResult } from "./output.ts";
import type { PingResult, SessionOptions, SessionProfile } from "./protocol.ts";

function runningSession({ profile, headless, downloadDir, pid, firefoxPid }: PingResult) {
	if (!profile) {
		throw new FirefoxError(
			"An older version of this CLI started the running Firefox session. "
			+ "Run `firefox stop`, then `firefox start`.",
		);
	}
	return { status: "running" as const, profile, headless, downloadDir, pid, firefoxPid };
}

type RunningSession = ReturnType<typeof runningSession>;

function describeProfile(profile: SessionProfile) {
	switch (profile.type) {
		case "default": return "a copy of the default profile";
		case "named": return `a copy of profile "${profile.name}"`;
		case "clean": return "a clean profile";
	}
}

function describeSession({ profile, headless, downloadDir, firefoxPid }: RunningSession) {
	const mode = headless ? ", headless because no display was found" : "";
	const downloads = downloadDir === undefined ? "" : `, downloads in ${downloadDir}`;
	return `with ${describeProfile(profile)}${mode}${downloads} (PID ${firefoxPid})`;
}

async function startSession({ profile, downloadDir }: SessionOptions) {
	const { started, ...running } = await ensureFirefox("interactive", { profile, downloadDir });
	const session = runningSession(running);
	if (!isDeepStrictEqual(session.profile, profile)) {
		throw new FirefoxError(
			`Firefox is already running with ${describeProfile(session.profile)}, not ${describeProfile(profile)}. `
			+ "Use the running session, or run `firefox stop` first.",
		);
	}
	if (downloadDir !== undefined && session.downloadDir !== downloadDir) {
		throw new FirefoxError(
			`Firefox is already running with ${session.downloadDir ?? "the download settings of its profile"}, `
			+ `not ${downloadDir}, for downloads. Use the running session, or run \`firefox stop\` first.`,
		);
	}
	return { ...session, started };
}

async function sessionStatus() {
	const session = await pingFirefox("interactive");
	return session ? runningSession(session) : { status: "stopped" as const };
}

async function stopSession() {
	const running = await pingFirefox("interactive");
	if (!running) return { status: "stopped", wasRunning: false };
	try {
		await request("interactive", "stop", {}, { timeoutMs: 30_000 });
		// An older service replies before it stops, and would then delete the socket of a new session.
		if (!running.profile) await waitForExit(running.pid, 15_000);
		return { status: "stopped", wasRunning: true };
	} catch (error) {
		if (error instanceof FirefoxUnavailableError) return { status: "stopped", wasRunning: false };
		throw error;
	}
}

/** The working directory of the service differs from the caller's. */
function parseDirectory(value: string) {
	if (!value) throw new InvalidArgumentError("Use a path that is not empty.");
	return resolve(value);
}

export function addSessionCommands(program: Command) {
	const cleanOption = new Option("--no-profile", "use a clean profile").conflicts("profile");
	// Commander reads "--no-profile" as "profile = false", which would hide a conflict with --profile.
	cleanOption.negate = false;

	program.commandsGroup("Session:");
	program
		.command("start")
		.addHelpText("after", "\nHeadless sessions stop after 30 idle minutes by default and delete their private profile. "
			+ "Commands and tracked downloads pause the timer. Checking status does not reset it. "
			+ "Set FIREFOX_INTERACTIVE_IDLE_MS before starting Firefox to change the delay in milliseconds or use 0 to disable it.")
		.description("start the shared Firefox session with a private copy of the default profile")
		.option("--profile <name>", "copy the profile with this name instead")
		.addOption(cleanOption)
		.option("--download-dir <path>", "save downloads in this directory instead of the one in the profile", parseDirectory)
		.action(async (
			{ profile: name, noProfile, downloadDir }: { profile?: string; noProfile?: boolean; downloadDir?: string },
		) => {
			const profile: SessionProfile = noProfile
				? { type: "clean" }
				: name === undefined ? { type: "default" } : { type: "named", name };
			printResult(
				await startSession({ profile, downloadDir }),
				(session) => `✓ Firefox ${session.started ? "started" : "is already running"} ${describeSession(session)}`,
				program.opts(),
			);
		});
	program
		.command("status")
		.description("show whether the shared Firefox session is running")
		.action(async () => printResult(
			await sessionStatus(),
			(session) => session.status === "stopped"
				? "Firefox is stopped"
				: `Firefox is running ${describeSession(session)}`,
			program.opts(),
		));
	program
		.command("stop")
		.description("stop the shared Firefox session and delete its private profile")
		.action(async () => printResult(
			await stopSession(),
			({ wasRunning }) => wasRunning ? "✓ Firefox stopped" : "Firefox is not running",
			program.opts(),
		));
}
