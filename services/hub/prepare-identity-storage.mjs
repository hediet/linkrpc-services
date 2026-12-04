import { randomUUID } from "node:crypto";
import { lstat, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// One-time move of the Hub's HubRPC-era identity store to LinkRPC's location.
// A separate LinkRPC store created after the package migration (without the
// original identities) is archived, never deleted.
export async function prepareIdentityStorage(configHome, log = console.log) {
	const legacy = join(configHome, "hubrpc");
	const current = join(configHome, "linkrpc");
	const legacyStat = await statIfPresent(legacy);
	if (!legacyStat) {
		return;
	}
	if (!legacyStat.isDirectory()) {
		throw new Error(`Legacy Hub identity storage is not a directory: ${legacy}`);
	}

	const currentStat = await statIfPresent(current);
	if (currentStat?.isSymbolicLink()) {
		await unlink(current);
	} else if (currentStat?.isDirectory()) {
		const archive = join(configHome, `linkrpc.before-legacy-restore.${randomUUID()}`);
		await rename(current, archive);
		log(`Preserved the separate LinkRPC identity directory at ${archive}`);
	} else if (currentStat) {
		throw new Error(`LinkRPC identity storage is not a directory: ${current}`);
	}
	await rename(legacy, current);
	log(`Moved original Hub identity storage from ${legacy} to ${current}`);
}

async function statIfPresent(path) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const configHome = process.argv[2];
	if (!configHome) {
		throw new Error("Hub configuration home is required");
	}
	await prepareIdentityStorage(configHome);
}
