import type { Command } from "commander";
import { FirefoxUnavailableError, request } from "./ipc.ts";
import { printResult } from "./output.ts";

type SessionStatus =
	| { status: "stopped" }
	| { status: "running"; pid: number; firefoxPid: number; headless: boolean };

async function sessionStatus(): Promise<SessionStatus> {
	try {
		const { pid, firefoxPid, headless } = await request("interactive", "ping", {}, { timeoutMs: 5_000 });
		return { status: "running", pid, firefoxPid, headless };
	} catch (error) {
		if (error instanceof FirefoxUnavailableError) return { status: "stopped" };
		throw error;
	}
}

function formatStatus(session: SessionStatus) {
	if (session.status === "stopped") return "Firefox is stopped";
	return `Firefox is running${session.headless ? " headless" : ""} (PID ${session.firefoxPid})`;
}

export function addSessionCommands(program: Command) {
	program.commandsGroup("Session:");
	program
		.command("status")
		.description("show whether the shared Firefox session is running")
		.action(async () => printResult(await sessionStatus(), formatStatus, program.opts()));
}
