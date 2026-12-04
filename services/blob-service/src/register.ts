import type { LinkRpcConnection } from "@hediet/linkrpc";
import { blobServiceInterface } from "./interface";
import type { BlobService } from "./service";

export function registerBlobService(connection: LinkRpcConnection, service: BlobService, serviceId: string): void {
	connection.register(
		blobServiceInterface,
		{
			createUpload: service.createUpload,
			createDownload: service.createDownload,
			statObject: service.statObject,
			deleteObject: service.deleteObject,
			listObjects: service.listObjects,
			getNamespaceQuota: service.getNamespaceQuota,
			setNamespaceQuota: service.setNamespaceQuota,
			putObjectFallback: service.putObjectFallback,
			getObjectFallback: service.getObjectFallback,
			readObjectChunk: service.readObjectChunk,
			collectGarbage: service.collectGarbage,
		},
		{ serviceId },
	);
}
