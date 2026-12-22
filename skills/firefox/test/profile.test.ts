import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { delimiter, join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { getProfilesDir, prepareProfile } from "../lib/firefox.ts";
import { isolatedCache, isolatedHomeEnv } from "./support.ts";

const SHELL_SYNTAX_NAME = 'a "$(touch injected)" b';

function setEnv(t: TestContext, name: string, value: string) {
	const original = process.env[name];
	process.env[name] = value;
	t.after(() => {
		if (original === undefined) delete process.env[name];
		else process.env[name] = original;
	});
}

async function fakeProfile(t: TestContext) {
	const home = await isolatedCache(t);
	for (const [name, value] of Object.entries(isolatedHomeEnv(home))) setEnv(t, name, value);

	const profilesDir = getProfilesDir();
	assert.ok(profilesDir.startsWith(home + sep), `Refusing to write outside the fixture: ${profilesDir}`);
	const sourceDir = join(profilesDir, SHELL_SYNTAX_NAME);
	await mkdir(sourceDir, { recursive: true, mode: 0o755 });
	await writeFile(join(profilesDir, "profiles.ini"), `[Install1]\nDefault=${SHELL_SYNTAX_NAME}\n`);
	await writeFile(join(sourceDir, "cookies.sqlite"), "cookies");
	return { home, profilesDir, sourceDir, profileDir: join(home, "copy") };
}

test("the default profile copy is private and does not change the source", async (t) => {
	const { home, sourceDir, profileDir } = await fakeProfile(t);
	const userJs = join(home, "dotfiles-user.js");
	await writeFile(userJs, "// mine\n");
	await symlink(userJs, join(sourceDir, "user.js"));
	await writeFile(join(sourceDir, "sessionstore.jsonlz4"), "tabs");

	await prepareProfile(profileDir, { type: "default" });
	assert.equal(await readFile(join(profileDir, "cookies.sqlite"), "utf8"), "cookies");
	assert.equal(existsSync(join(profileDir, "sessionstore.jsonlz4")), false);
	assert.equal((await stat(profileDir)).mode & 0o777, 0o700);
	assert.match(await readFile(join(profileDir, "user.js"), "utf8"), /^\/\/ mine\n[\s\S]*fxaccounts/);
	assert.equal(await readFile(userJs, "utf8"), "// mine\n");
});

test("a named profile comes from the Profile Groups database", async (t) => {
	const { profilesDir, profileDir } = await fakeProfile(t);
	await mkdir(join(profilesDir, "Profile Groups"));
	const db = new Database(join(profilesDir, "Profile Groups", "group.sqlite"));
	db.exec("CREATE TABLE Profiles (path TEXT, name TEXT)");
	db.prepare("INSERT INTO Profiles VALUES (?, ?)").run(SHELL_SYNTAX_NAME, "Work");
	db.close();

	await prepareProfile(profileDir, { type: "named", name: "Work" });
	assert.equal(existsSync(join(profileDir, "cookies.sqlite")), true);
	await assert.rejects(
		prepareProfile(profileDir, { type: "named", name: "Home" }),
		/named "Home"\. Available profiles: Work/,
	);
});

test("an incomplete profile copy is an error", { skip: process.getuid?.() === 0 }, async (t) => {
	const { sourceDir, profileDir } = await fakeProfile(t);
	await chmod(join(sourceDir, "cookies.sqlite"), 0o000);
	await assert.rejects(prepareProfile(profileDir, { type: "default" }), /Could not copy.*Permission denied/s);
});

test("a profile copy that hangs is stopped", { skip: process.platform === "win32" }, async (t) => {
	const { home, profileDir } = await fakeProfile(t);
	const binDir = join(home, "bin");
	await mkdir(binDir);
	await writeFile(join(binDir, "rsync"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
	setEnv(t, "PATH", `${binDir}${delimiter}${process.env.PATH}`);

	await assert.rejects(
		prepareProfile(profileDir, { type: "default" }, 200),
		/Could not copy the Firefox profile within 200ms/,
	);
});
