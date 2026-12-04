# Blob service

## Direct transfers

`createUpload` and `createDownload` issue signed URLs for direct transfers. With
`BLOB_DIRECT_BASE_URL` they are HTTP URLs on that base; otherwise they are on the
service's direct Unix socket (`BLOB_SOCKET_PATH`, the canonical
`/run/direct/<service id>/socket` in containers that mount the socket volume):
`http+unix://<URI-encoded socket path>/object?token=…`. Node's `fetch` cannot
fetch those; use `fetchBlobUrl` from `@hediet/linkrpc-blob-service/fetch`, which
fetches both forms. Either way the URL works only where its socket or host is
reachable. `getObjectFallback` returns a whole object inline, subject to
`BLOB_HUB_FALLBACK_MAX_BYTES` (4 MiB by default).

## Blob reads through Hub

For larger objects or callers without direct HTTP access, use `readObjectChunk`:

```ts
const chunk = await blobs.readObjectChunk({
	namespace: "score-manager-pdf",
	key: sha256,
	offset: 0,
	length: MAX_BLOB_READ_CHUNK_BYTES,
	expectedSha256: sha256,
});
```

Each response contains `object`, `base64`, `offset`, `byteLength`, `totalSize`,
and `complete`. Decode the base64, advance by `byteLength`, and repeat until
`complete`. Chunks are limited to 4 MiB and the configured inline transport
limit, whichever is smaller. The store reads only the requested range rather
than loading the whole blob for each request.

Pin `expectedSha256` on every call to detect an object key changing between
reads. Verify the assembled bytes against that SHA-256; metadata alone is not
byte verification. Offset equal to the object size returns an empty completed
chunk, including for an empty object. Negative, fractional, unsafe or
out-of-bounds offsets and invalid lengths fail explicitly. Missing objects,
changed hashes and stored-file size mismatches also fail.

This is a read-only Hub capability; consumers need invoke permission for
`blob-service.readObjectChunk`, not host-command or direct HTTP access.
