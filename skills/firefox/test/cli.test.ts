import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const CLI_PATH = fileURLToPath(new URL("../firefox", import.meta.url));

async function isolatedCache(t: TestContext) {
	const cacheDir = await mkdtemp(join(tmpdir(), "ff-"));
	t.after(() => rm(cacheDir, { recursive: true, force: true }));
	return cacheDir;
}

function runCli(cacheDir: string, ...args: string[]) {
	return new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve) => {
		const child = execFile(
			process.execPath,
			[CLI_PATH, ...args],
			{ env: { ...process.env, FIREFOX_SKILL_CACHE: cacheDir }, timeout: 10_000 },
			(_error, stdout, stderr) => resolve({ exitCode: child.exitCode, stdout, stderr }),
		);
	});
}

async function serveReply(t: TestContext, cacheDir: string, reply: string) {
	const runtimeDir = join(cacheDir, "runtime");
	await mkdir(runtimeDir);
	const server = createServer((socket) => socket.once("data", () => socket.end(reply)));
	await new Promise<void>((resolve) => server.listen(join(runtimeDir, "interactive.sock"), resolve));
	t.after(() => server.close());
}

test("help lists commands by group", async (t) => {
	const { exitCode, stdout } = await runCli(await isolatedCache(t), "--help");
	assert.equal(exitCode, 0);
	assert.match(stdout, /Session:\n\s+status/);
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
	const result = { kind: "interactive", pid: 10, firefoxPid: 11, headless: true };
	await serveReply(t, cacheDir, `${JSON.stringify({ id: "1", ok: true, result })}\n`);

	const { exitCode, stdout } = await runCli(cacheDir, "status", "--json");
	assert.equal(exitCode, 0);
	assert.deepEqual(JSON.parse(stdout), { status: "running", pid: 10, firefoxPid: 11, headless: true });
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
