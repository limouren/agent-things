import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { isolatedCache, isolatedSession, runCli, runScript } from "./support.ts";

async function serveReply(t: TestContext, cacheDir: string, reply: string) {
	const runtimeDir = join(cacheDir, "runtime");
	await mkdir(runtimeDir);
	const requests: string[] = [];
	const server = createServer((socket) => socket.once("data", (data) => {
		requests.push(data.toString());
		socket.end(reply);
	}));
	await new Promise<void>((resolve) => server.listen(join(runtimeDir, "interactive.sock"), resolve));
	t.after(() => server.close());
	return requests;
}

test("help lists commands by group", async (t) => {
	const { exitCode, stdout } = await runCli(await isolatedCache(t), "--help");
	assert.equal(exitCode, 0);
	assert.match(stdout, /Session:\n +start .*\n(?: +.*\n)* +status .*\n +stop /);
});

test("wait sends milliseconds with the Firefox MCP default and cap", async (t) => {
	const cacheDir = await isolatedCache(t);
	const requests = await serveReply(t, cacheDir, '{"ok":true,"result":{"tab":"t1","url":"about:blank"}}\n');
	for (const options of [[], ["--timeout", "3000"], ["--timeout", "30001"], ["--timeout", "0"]]) {
		const { exitCode, stderr } = await runCli(cacheDir, "wait", "--text", "Ready", ...options);
		assert.equal(exitCode, 0, stderr);
	}
	assert.deepEqual(requests.map((request) => JSON.parse(request).params.timeoutMs), [5000, 3000, 30000, 0]);
});

test("an unknown command fails with one error on stderr", async (t) => {
	const cacheDir = await isolatedCache(t);
	const human = await runCli(cacheDir, "bogus");
	assert.deepEqual(human, { exitCode: 1, stdout: "", stderr: "✗ unknown command 'bogus'\n" });

	const json = await runCli(cacheDir, "bogus", "--json");
	assert.equal(json.exitCode, 1);
	assert.equal(json.stdout, "");
	assert.deepEqual(JSON.parse(json.stderr), {
		error: { name: "UsageError", message: "unknown command 'bogus'" },
	});
});

test("javascript: URLs are rejected before Firefox is used", async (t) => {
	const cacheDir = await isolatedCache(t);
	for (const command of ["open", "read"]) {
		for (const url of ["javascript:alert(1)", " JAVA\nscript:alert(1)"]) {
			const { exitCode, stderr } = await runCli(cacheDir, command, url);
			assert.equal(exitCode, 1);
			assert.match(stderr, /javascript: URLs are not allowed/);
		}
	}
	assert.equal(existsSync(join(cacheDir, "runtime")), false);
});

test("status succeeds when Firefox is stopped", async (t) => {
	const cacheDir = await isolatedCache(t);
	const human = await runCli(cacheDir, "status");
	assert.deepEqual(human, { exitCode: 0, stdout: "Firefox is stopped\n", stderr: "" });

	const json = await runCli(cacheDir, "status", "--json");
	assert.equal(json.exitCode, 0);
	assert.deepEqual(JSON.parse(json.stdout), { status: "stopped" });
});

test("status reports a running service", async (t) => {
	const cacheDir = await isolatedCache(t);
	const result = { kind: "interactive", profile: { type: "clean" }, pid: 10, firefoxPid: 11, headless: true };
	await serveReply(t, cacheDir, `${JSON.stringify({ id: "1", ok: true, result })}\n`);

	const { exitCode, stdout } = await runCli(cacheDir, "status", "--json");
	assert.equal(exitCode, 0);
	assert.deepEqual(JSON.parse(stdout), {
		status: "running",
		profile: { type: "clean" },
		pid: 10,
		firefoxPid: 11,
		headless: true,
	});
});

test("status does not report a failing service as stopped", async (t) => {
	const cacheDir = await isolatedCache(t);
	const error = { name: "TimeoutError", message: "Page did not respond" };
	await serveReply(t, cacheDir, `${JSON.stringify({ id: "1", ok: false, error })}\n`);

	const { exitCode, stdout, stderr } = await runCli(cacheDir, "status", "--json");
	assert.equal(exitCode, 1);
	assert.equal(stdout, "");
	assert.deepEqual(JSON.parse(stderr), { error });
});

test("start does not reuse a session with a different profile", async (t) => {
	const cacheDir = await isolatedCache(t);
	const result = { kind: "interactive", profile: { type: "default" }, pid: 10, firefoxPid: 11, headless: false };
	await serveReply(t, cacheDir, `${JSON.stringify({ id: "1", ok: true, result })}\n`);

	for (const options of [["--no-profile"], ["--profile", "Work"]]) {
		const { exitCode, stderr } = await runCli(cacheDir, "start", ...options);
		assert.equal(exitCode, 1);
		assert.match(stderr, /already running with a copy of the default profile, not .*firefox stop/);
	}

	const same = await runCli(cacheDir, "start", "--json");
	assert.equal(same.exitCode, 0);
	assert.equal(JSON.parse(same.stdout).started, false);
});

test("start rejects --profile with --no-profile", async (t) => {
	const cacheDir = await isolatedCache(t);
	for (const options of [["--profile", "Work", "--no-profile"], ["--no-profile", "--profile", "Work"]]) {
		const { exitCode, stderr } = await runCli(cacheDir, "start", ...options);
		assert.equal(exitCode, 1);
		assert.match(stderr, /cannot be used with/);
	}
});

test("start does not replace a service that fails to answer", async (t) => {
	const cacheDir = await isolatedCache(t);
	await serveReply(t, cacheDir, "not JSON\n");

	const { exitCode, stderr } = await runCli(cacheDir, "start", "--no-profile");
	assert.equal(exitCode, 1);
	assert.match(stderr, /Invalid response from Firefox/);
	assert.equal(existsSync(join(cacheDir, "runtime", "interactive.sock")), true);
});

test("a failed start reports the cause and leaves no profile", async (t) => {
	const cacheDir = await isolatedCache(t);
	const { exitCode, stderr } = await runCli(cacheDir, "start");
	assert.equal(exitCode, 1);
	assert.match(stderr, /^✗ Could not find a default Firefox profile\. Use --no-profile/);
	assert.equal(existsSync(join(cacheDir, "interactive-profile")), false);
});

test("the Windows pipe name depends on the cache directory", async (t) => {
	const script = `
		Object.defineProperty(process, "platform", { value: "win32" });
		const { serviceSocketPath } = await import(${JSON.stringify(new URL("../lib/ipc.ts", import.meta.url))});
		console.log(serviceSocketPath("interactive"));
	`;
	const pipeName = async (cacheDir: string) => (await promisify(execFile)(
		process.execPath,
		["--input-type=module", "--eval", script],
		{ env: { ...process.env, FIREFOX_SKILL_CACHE: cacheDir } },
	)).stdout;
	assert.notEqual(await pipeName(await isolatedCache(t)), await pipeName(await isolatedCache(t)));
});

test("a session from an older version can only be stopped", async (t) => {
	const cacheDir = await isolatedCache(t);
	const { pid } = spawnSync(process.execPath, ["--version"]);
	const result = { kind: "interactive", pid, firefoxPid: 11, headless: false };
	await serveReply(t, cacheDir, `${JSON.stringify({ id: "1", ok: true, result })}\n`);

	for (const args of [["status"], ["start"], ["start", "--no-profile"]]) {
		const { exitCode, stdout, stderr } = await runCli(cacheDir, ...args, "--json");
		assert.equal(exitCode, 1);
		assert.equal(stdout, "");
		assert.match(JSON.parse(stderr).error.message, /older version.*`firefox stop`, then `firefox start`/);
	}
	assert.deepEqual(await runCli(cacheDir, "stop"), { exitCode: 0, stdout: "✓ Firefox stopped\n", stderr: "" });
});

test("start rejects a download directory that a session deletes, and changes no files", async (t) => {
	const cacheDir = await isolatedSession(t);
	const interactive = join(cacheDir, "interactive-profile");
	const content = join(cacheDir, "content-profile");
	const file = join(interactive, "keep");
	await mkdir(interactive);
	await writeFile(file, "");
	await symlink(cacheDir, join(cacheDir, "link"), "junction");

	for (const directory of [
		interactive,
		join(interactive, "new", "files"),
		join(content, "files"),
		join(cacheDir, "link", "interactive-profile", "files"),
		join(cacheDir, "link", "content-profile"),
	]) {
		const { exitCode, stderr } = await runCli(cacheDir, "start", "--no-profile", "--download-dir", directory);
		assert.equal(exitCode, 1);
		assert.match(stderr, /^✗ Cannot save downloads in .*Use a different directory\.\n$/);
	}
	assert.deepEqual(await readdir(interactive), ["keep"]);
	assert.equal(existsSync(content), false);
	await rm(interactive, { recursive: true });
});

test("the service rejects an unknown kind before it deletes files", async (t) => {
	const cacheDir = await isolatedCache(t);
	const file = join(cacheDir, "other-profile", "keep");
	await mkdir(join(cacheDir, "other-profile"));
	await writeFile(file, "");

	const { exitCode, stderr } = await runScript(cacheDir, "lib/service.ts", "other", '{"profile":{"type":"clean"}}');
	assert.equal(exitCode, 1);
	assert.equal(stderr, "This is an internal Firefox service.\n");
	assert.equal(existsSync(file), true);
});
