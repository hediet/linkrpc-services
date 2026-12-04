import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ServiceDebuggerProvider } from "@hediet/linkrpc-infra/service";
import { startNodeDebuggerHelper } from "./nodeDebugger";
import { nodeDebuggerDescriptorMetadata } from "./protocol";

export function createNodeDebuggerProvider(): ServiceDebuggerProvider {
	const helperEntrypoint = path.join(path.dirname(fileURLToPath(import.meta.url)), "nodeDebuggerHelperProcess.ts");
	return {
		async start({ parentServiceId, parentProcessLabel, log }) {
			const helper = await startNodeDebuggerHelper({
				parentServiceId,
				parentProcessLabel,
				helperEntrypoint,
				log,
			});
			return {
				metadata: nodeDebuggerDescriptorMetadata(helper.reference),
				closed: helper.closed,
				dispose: () => helper.dispose(),
			};
		},
	};
}
