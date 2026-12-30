import { execFile, type ExecFileException, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { privateProfileDir } from "./cache.ts";
import { FirefoxError } from "./ipc.ts";
import type { SessionProfile } from "./protocol.ts";

const FLATPAK_APP_ID = "org.mozilla.firefox";
const RSYNC_SOURCE_FILES_VANISHED = 24;
const PROFILE_COPY_TIMEOUT_MS = 120_000;

const PROFILE_COPY_EXCLUDES = [
	".parentlock",
	"lock",
	"crashes",
	"datareporting",
	"cache2",
	"startupCache",
	"thumbnails",
	"safebrowsing",
	"sessionstore*",
	"sessionCheckpoints.json",
	"*.sqlite-wal",
	"*.sqlite-shm",
	"favicons.sqlite",
];

const PRIVACY_PREFS = `
user_pref("identity.fxaccounts.enabled", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("toolkit.telemetry.enabled", false);
`;

function errorCode(error: unknown) {
	return (error as NodeJS.ErrnoException).code;
}

export function getProfilesDir() {
	const home = homedir();
	switch (process.platform) {
		case "darwin":
			return join(home, "Library", "Application Support", "Firefox");
		case "win32":
			return join(process.env.APPDATA || "", "Mozilla", "Firefox");
		default: {
			// Native Firefox first, then Flatpak. Newer Firefox uses the XDG config layout.
			const flatpakHome = join(home, ".var", "app", FLATPAK_APP_ID);
			const candidates = [
				join(home, ".mozilla", "firefox"),
				join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "mozilla", "firefox"),
				join(flatpakHome, "config", "mozilla", "firefox"),
				join(flatpakHome, ".mozilla", "firefox"),
			];
			return candidates.find((dir) => existsSync(join(dir, "profiles.ini"))) || candidates[0];
		}
	}
}

function findNativeFirefox() {
	const env = process.env;
	const candidates: Partial<Record<NodeJS.Platform, string[]>> = {
		darwin: [
			"/Applications/Firefox.app/Contents/MacOS/firefox",
			join(homedir(), "Applications/Firefox.app/Contents/MacOS/firefox"),
		],
		linux: [
			"/usr/bin/firefox",
			"/usr/bin/firefox-esr",
			"/snap/bin/firefox",
			...(env.PATH || "").split(delimiter).filter(Boolean).map((dir) => join(dir, "firefox")),
		],
		win32: [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]
			.map((dir) => join(dir || "", "Mozilla Firefox", "firefox.exe")),
	};
	return candidates[process.platform]?.find((path) => existsSync(path));
}

function flatpakFirefoxIsInstalled() {
	return spawnSync("flatpak", ["info", "--show-ref", FLATPAK_APP_ID], { stdio: "ignore" }).status === 0;
}

/** Returned `args` come before Firefox's own arguments. A sandboxed Firefox can read only these directories. */
export function findFirefoxLauncher(headless: boolean, profileDir: string, downloadDir?: string) {
	const command = findNativeFirefox();
	if (command) return { command, args: [], sandboxed: false };
	if (process.platform === "linux" && flatpakFirefoxIsInstalled()) {
		// The sandbox cannot see the private profile unless we grant access to it.
		const access = [profileDir, ...(downloadDir === undefined ? [] : [downloadDir])].map((dir) => `--filesystem=${dir}`);
		// A killed service cannot run its shutdown handler. Do not leave a headless sandbox behind.
		const args = ["run", ...(headless ? ["--die-with-parent"] : []), ...access, FLATPAK_APP_ID];
		return { command: "flatpak", args, sandboxed: true };
	}
	throw new FirefoxError(`Could not find Firefox (native or Flatpak ${FLATPAK_APP_ID})`);
}

function findDefaultProfile() {
	const profilesDir = getProfilesDir();
	const iniPath = join(profilesDir, "profiles.ini");
	if (existsSync(iniPath)) {
		const ini = readFileSync(iniPath, "utf8");

		// The Install section names the profile that this Firefox installation uses.
		const installDefault = ini.match(/\[Install[^\]]*\][\s\S]*?Default=(.+)/)?.[1];
		if (installDefault) {
			const path = resolve(profilesDir, installDefault.trim());
			if (existsSync(path)) return path;
		}

		for (const section of ini.split(/\[Profile\d+\]/)) {
			const path = section.includes("Default=1") && section.match(/Path=(.+)/)?.[1];
			if (path) return resolve(profilesDir, path.trim());
		}
	}
	throw new FirefoxError("Could not find a default Firefox profile. Use --no-profile for a clean session.");
}

/** Read display names from the Profile Groups databases of the Firefox Profiles feature. */
function listNamedProfiles() {
	const profilesDir = getProfilesDir();
	const groupsDir = join(profilesDir, "Profile Groups");
	if (!existsSync(groupsDir)) return [];

	return readdirSync(groupsDir)
		.filter((file) => file.endsWith(".sqlite"))
		.flatMap((file) => {
			let db: Database.Database | undefined;
			try {
				db = new Database(join(groupsDir, file), { readonly: true });
				return db.prepare<[], { name: string; path: string }>("SELECT name, path FROM Profiles").all();
			} catch (error) {
				// Other databases here can be locked or have no Profiles table.
				if (error instanceof Database.SqliteError) return [];
				throw error;
			} finally {
				db?.close();
			}
		})
		.map(({ name, path }) => ({ name, path: resolve(profilesDir, path) }))
		.filter(({ path }) => existsSync(path));
}

function findNamedProfile(name: string) {
	const profiles = listNamedProfiles();
	const matches = profiles.filter((profile) => profile.name === name);
	if (matches.length === 0) {
		const names = profiles.map((profile) => profile.name).join(", ");
		throw new FirefoxError(
			`Could not find Firefox profile named "${name}".${names && ` Available profiles: ${names}`}`,
		);
	}
	if (matches.length > 1) {
		console.error(`⚠ Found ${matches.length} profiles named "${name}", using the first one (${matches[0].path})`);
	}
	return matches[0].path;
}

async function copyProfile(sourceDir: string, profileDir: string, timeoutMs: number) {
	const excludes = PROFILE_COPY_EXCLUDES.map((pattern) => `--exclude=${pattern}`);
	try {
		// Do not copy permissions (-p): profileDir must stay private when the source is not.
		await promisify(execFile)("rsync", ["-rlt", ...excludes, `${sourceDir}/`, `${profileDir}/`], {
			timeout: timeoutMs,
		});
	} catch (error) {
		const { code, killed, message, stderr } = error as ExecFileException;
		// A running Firefox can delete temporary files during the copy.
		if (code === RSYNC_SOURCE_FILES_VANISHED) return;
		if (killed) {
			throw new FirefoxError(`Could not copy the Firefox profile within ${timeoutMs}ms`, { cause: error });
		}
		throw new FirefoxError(`Could not copy the Firefox profile: ${stderr?.trim() || message}`, { cause: error });
	}
}

async function addPrivacyPrefs(profileDir: string) {
	const userJs = join(profileDir, "user.js");
	let existing = "";
	try {
		existing = await readFile(userJs, "utf8");
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	// The copy can be a symlink to the user's own file, so replace it instead of writing through it.
	await rm(userJs, { force: true });
	await writeFile(userJs, existing + PRIVACY_PREFS);
}

/** Follows symbolic links in the part of the path that exists. */
function realPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
		return join(realPath(dirname(path)), basename(path));
	}
}

function contains(parent: string, path: string) {
	// macOS and Windows usually ignore letter case. On other systems, this only rejects a few more paths.
	const route = relative(realPath(parent).toLowerCase(), realPath(path).toLowerCase());
	return route !== ".." && !route.startsWith(`..${sep}`) && !isAbsolute(route);
}

/** Call this before anything creates or deletes a directory. */
export function requireLastingDownloadDir(downloadDir: string) {
	for (const kind of ["interactive", "content"] as const) {
		const profileDir = privateProfileDir(kind);
		if (contains(profileDir, downloadDir)) {
			throw new FirefoxError(
				`Cannot save downloads in ${downloadDir}, because Firefox sessions delete ${profileDir}. Use a different directory.`,
			);
		}
	}
}

export async function prepareProfile(
	profileDir: string,
	profile: SessionProfile,
	copyTimeoutMs = PROFILE_COPY_TIMEOUT_MS,
) {
	await rm(profileDir, { recursive: true, force: true });
	await mkdir(profileDir, { recursive: true, mode: 0o700 });
	if (profile.type !== "clean") {
		const sourceDir = profile.type === "named" ? findNamedProfile(profile.name) : findDefaultProfile();
		await copyProfile(sourceDir, profileDir, copyTimeoutMs);
	}
	await addPrivacyPrefs(profileDir);
}
