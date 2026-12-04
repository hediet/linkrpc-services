import { z } from "zod";

export const metadataSchema = z.record(z.string(), z.json()).refine(
	(value) => JSON.stringify(value).length <= 8192,
	{ message: "metadata must be at most 8192 encoded characters" },
);

export type BlobMetadata = z.infer<typeof metadataSchema>;
