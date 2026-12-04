import type { ContainerInfo } from "@hediet/linkrpc-docker-provenance";

// graphb sets this label to a container's scope and rejects user labels starting with `graphb.`,
// so components cannot forge it.
const GRAPHB_KEY = "graphb.key";

const validSegment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface DerivedContainerIdentity {
	readonly identitySlot: string;
	readonly serviceIdNamespace: string;
	readonly provenancePath: string;
}

export function deriveContainerIdentity(
	container: ContainerInfo,
	options: {
		readonly graphbRootScope: string;
		readonly identitySlotPrefix: string;
		readonly serviceIdPrefix: string;
	},
): DerivedContainerIdentity {
	const { componentPath, containerId } = provenance(container, options.graphbRootScope);
	if (!componentPath || componentPath.length === 0 || componentPath.some((segment) => !validSegment.test(segment))) {
		throw new Error(`container ${container.id} has no valid extension provenance label`);
	}
	if (!containerId || !validSegment.test(containerId)) {
		throw new Error(`container ${container.id} has no valid container provenance label`);
	}

	const provenanceSegments = componentPath.at(-1) === containerId ? componentPath : [...componentPath, containerId];
	const provenancePath = provenanceSegments.join("/");
	return {
		identitySlot: `${options.identitySlotPrefix}${provenancePath}`,
		serviceIdNamespace: `${options.serviceIdPrefix}${provenancePath}`,
		provenancePath,
	};
}

/** The component path and container id of a graphb container (`<root scope>/<path>/<id>`). */
function provenance(
	container: ContainerInfo,
	graphbRootScope: string,
): {
	componentPath: string[] | undefined;
	containerId: string | undefined;
} {
	const normalizedRoot = graphbRootScope.endsWith("/") ? graphbRootScope.slice(0, -1) : graphbRootScope;
	const graphbKey = container.labels?.[GRAPHB_KEY];
	if (graphbKey === undefined || !graphbKey.startsWith(`${normalizedRoot}/`)) {
		throw new Error(`container ${container.id} has no valid graphb provenance label`);
	}
	const segments = graphbKey.slice(normalizedRoot.length + 1).split("/");
	return { componentPath: segments.slice(0, -1), containerId: segments.at(-1) };
}
