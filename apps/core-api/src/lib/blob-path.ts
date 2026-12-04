/**
 * Blob storage paths are DERIVED from content CIDs, never stored:
 *
 *     blobs/{originAppId}/{cid}
 *
 * - Records stay portable: they carry the CID (`BlobRef.ref.$link`), and any
 *   deployment can resolve it against its own blob store.
 * - Tenancy-scoped: one origin app can never address another app's blobs.
 * - Content-addressed: identical bytes uploaded twice land on the same
 *   object (free dedup); no extension needed — the MIME type lives on the
 *   blob ref and is set as the object's Content-Type at upload.
 */

/** Sanity pattern for CIDs: URL-safe base32/base58/base64url tokens. */
const SAFE_CID_SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * Sanity pattern for tenant segments (`originAppId`, which is an AT Protocol
 * DID such as `did:web:did.voxpop.audio` or `did:plc:...`, or a slug in tests).
 * Allows `:`, `.`, and `%` (for percent-encoded ports) while blocking path
 * separators and traversal (`..`).
 */
const SAFE_TENANT_SEGMENT = /^[A-Za-z0-9._:%-]+$/;

export function isSafeTenantSegment(segment: string): boolean {
    return (
        SAFE_TENANT_SEGMENT.test(segment) &&
        !segment.includes('..') &&
        !segment.startsWith('.') &&
        !segment.endsWith('.')
    );
}

/**
 * Derive the storage object path for a blob. Returns null when either
 * segment is missing or unsafe (defense against path traversal — a CID or
 * app id must never contain `/` or `..`).
 */
export function blobObjectPath(originAppId: string, cid: string): string | null {
    if (!isSafeTenantSegment(originAppId) || !SAFE_CID_SEGMENT.test(cid)) return null;
    return `blobs/${originAppId}/${cid}`;
}
