import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Unix socket paths have a limit of about 100 bytes, so an override must be a short path.
export const CACHE_DIR = process.env.FIREFOX_SKILL_CACHE
	? resolve(process.env.FIREFOX_SKILL_CACHE)
	: join(homedir(), ".cache", "firefox-skill");
