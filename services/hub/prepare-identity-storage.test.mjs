import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareIdentityStorage } from "./prepare-identity-storage.mjs";

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "hub-identity-storage-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

async function store(root, name, content) {
	const dir = join(root, name, "provisioned-identities");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "keystore.db"), content);
	return join(root, name);
}

const keystore = (root, name) => readFile(join(root, name, "provisioned-identities", "keystore.db"), "utf8");

test("moves the original store to the LinkRPC location", async (t) => {
	const root = await fixture(t);
	await store(root, "hubrpc", "original");
	await prepareIdentityStorage(root, () => {});
	assert.deepEqual(await readdir(root), ["linkrpc"]);
	assert.equal(await keystore(root, "linkrpc"), "original");
	await prepareIdentityStorage(root, () => assert.fail("Repeated startup should be a no-op"));
});

test("replaces the interim compatibility link with the original store", async (t) => {
	const root = await fixture(t);
	const legacy = await store(root, "hubrpc", "original");
	await symlink(legacy, join(root, "linkrpc"), "junction");
	await prepareIdentityStorage(root, () => {});
	assert.deepEqual(await readdir(root), ["linkrpc"]);
	assert.ok((await lstat(join(root, "linkrpc"))).isDirectory());
	assert.equal(await keystore(root, "linkrpc"), "original");
});

test("archives a separate new store before restoring the original one", async (t) => {
	const root = await fixture(t);
	await store(root, "hubrpc", "original");
	await store(root, "linkrpc", "new");
	await prepareIdentityStorage(root, () => {});
	const archives = (await readdir(root)).filter((name) => name.startsWith("linkrpc.before-legacy-restore."));
	assert.equal(archives.length, 1);
	assert.equal(await keystore(root, archives[0]), "new");
	assert.equal(await keystore(root, "linkrpc"), "original");
});

test("leaves LinkRPC-only and fresh installations unchanged", async (t) => {
	const root = await fixture(t);
	await prepareIdentityStorage(root, () => assert.fail("No migration is needed"));
	assert.deepEqual(await readdir(root), []);
	await store(root, "linkrpc", "existing");
	await prepareIdentityStorage(root, () => assert.fail("No migration is needed"));
	assert.equal(await keystore(root, "linkrpc"), "existing");
});

test("rejects non-directory storage without moving data", async (t) => {
	const root = await fixture(t);
	await store(root, "hubrpc", "original");
	await writeFile(join(root, "linkrpc"), "unexpected file");
	await assert.rejects(prepareIdentityStorage(root), /not a directory/);
	assert.equal(await keystore(root, "hubrpc"), "original");
});
