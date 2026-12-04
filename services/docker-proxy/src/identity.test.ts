import assert from "node:assert/strict";
import test from "node:test";
import { deriveContainerIdentity } from "./identity";

const options = {
	graphbRootScope: "/app",
	identitySlotPrefix: "extensions/",
	serviceIdPrefix: "example/hub/ext/",
};

test("derives the identity from graphb's scope label", () => {
	for (const [key, provenancePath] of [
		["/app/secret-store/secret-store", "secret-store"],
		["/app/worker/worker", "worker"],
		["/app/portal/pg-proxy/pg-proxy", "portal/pg-proxy"],
		["/app/api/app/backend", "api/app/backend"],
		["/app/agent/agent-host", "agent/agent-host"],
	]) {
		assert.deepEqual(deriveContainerIdentity({ id: "sha256", labels: { "graphb.key": key } }, options), {
			identitySlot: `extensions/${provenancePath}`,
			serviceIdNamespace: `example/hub/ext/${provenancePath}`,
			provenancePath,
		});
	}
});

test("rejects containers without graphb provenance in the configured scope", () => {
	const invalid: Record<string, string>[] = [
		{},
		{ "unrelated.container-id": "secret-store" },
		{ "dev.builder.managed": "true", "dev.builder.graph-resource": "root.secret-store.container.secret-store" },
		{ "graphb.key": "/other/worker/worker" },
		{ "graphb.key": "/app/worker" },
		{ "graphb.key": "/app//worker" },
		{ "graphb.key": "/app-x/worker/worker" },
	];
	for (const labels of invalid) {
		assert.throws(() => deriveContainerIdentity({ id: "sha256", labels }, options), /provenance/);
	}
});
