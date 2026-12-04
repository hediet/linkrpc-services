import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

const configPath = process.argv[2];
if (!configPath) {
	throw new Error("Hub configuration path is required");
}

const config = JSON.parse(await readFile(configPath, "utf8"));
for (const listener of config.listeners ?? []) {
	if (listener.type === "socket") {
		await mkdir(dirname(listener.path), { recursive: true });
	}
}
