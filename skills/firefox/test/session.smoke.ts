import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isolatedSession, runCli, serveFixtures, startBrowsing } from "./support.ts";

function assertNotRunning(pid: number) {
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("a clean session starts, rejects a different profile, stops and restarts", async (t) => {
	const cacheDir = await isolatedSession(t);
	const profileDir = join(cacheDir, "interactive-profile");
	const json = async (...args: string[]) => {
		const { exitCode, stdout, stderr } = await runCli(cacheDir, ...args, "--json");
		assert.equal(exitCode, 0, stderr);
		return JSON.parse(stdout);
	};

	const { started, ...session } = await json("start", "--no-profile");
	assert.equal(started, true);
	assert.deepEqual(session.profile, { type: "clean" });
	if (process.platform === "linux") assert.equal(session.headless, true);
	assert.equal((await stat(profileDir)).mode & 0o777, 0o700);

	assert.deepEqual(await json("start", "--no-profile"), { ...session, started: false });
	assert.equal((await runCli(cacheDir, "start")).exitCode, 1);
	assert.deepEqual(await json("status"), session);

	const url = `${await serveFixtures(t)}/article.html`;
	assert.equal((await runCli(cacheDir, "open", url)).stdout, `✓ Opened in t1: ${url}\n`);

	assert.deepEqual(await json("stop"), { status: "stopped", wasRunning: true });
	assert.equal(existsSync(profileDir), false);
	assertNotRunning(session.firefoxPid);
	assert.deepEqual(await json("stop"), { status: "stopped", wasRunning: false });

	const restarted = await json("start", "--no-profile");
	assert.equal(restarted.started, true);
	assert.notEqual(restarted.pid, session.pid);
});

test("a start during shutdown waits and gets a new session", async (t) => {
	const cacheDir = await isolatedSession(t);
	const first = JSON.parse((await runCli(cacheDir, "start", "--no-profile", "--json")).stdout);

	process.kill(first.pid, "SIGTERM");
	const second = await runCli(cacheDir, "start", "--no-profile", "--json");
	assert.equal(second.exitCode, 0, second.stderr);
	assert.equal(JSON.parse(second.stdout).started, true);
	assertNotRunning(first.firefoxPid);
	assert.equal(existsSync(join(cacheDir, "interactive-profile")), true);
});

test("headless sessions wait for commands and downloads, then stop even if polled", {
	skip: process.platform !== "linux",
}, async (t) => {
	t.mock.property(process, "env", { ...process.env, FIREFOX_INTERACTIVE_IDLE_MS: "2000" });
	const { cacheDir, downloadDir, json, baseUrl } = await startBrowsing(t);
	const { firefoxPid } = await json("status");
	await json("open", `${baseUrl}/downloads.html`);
	const wait = await runCli(cacheDir, "wait", "--text", "never", "--timeout", "3000");
	assert.match(wait.stderr, /Waited 3000 ms/);
	await json("click", "css=#slow");

	const deadline = Date.now() + 15_000;
	while ((await json("status")).status === "running" && Date.now() < deadline) await sleep(300);
	assertNotRunning(firefoxPid);
	assert.equal(existsSync(join(cacheDir, "interactive-profile")), false);
	assert.equal(await readFile(join(downloadDir, "slow.txt"), "utf8"), "first second");
});

test("content extraction uses its own session and cleans up when idle", async (t) => {
	const cacheDir = await isolatedSession(t);
	const url = `${await serveFixtures(t)}/article.html`;

	const { stdout, stderr } = await runCli(cacheDir, "read", url);
	assert.match(stdout, /Title: Fixture article[\s\S]*stable content/, stderr);
	assert.equal(JSON.parse((await runCli(cacheDir, "status", "--json")).stdout).status, "stopped");

	const deadline = Date.now() + 15_000;
	while (existsSync(join(cacheDir, "runtime", "content.sock")) && Date.now() < deadline) await sleep(100);
	assert.equal(existsSync(join(cacheDir, "runtime", "content.sock")), false);
	assert.equal(existsSync(join(cacheDir, "content-profile")), false);
});
