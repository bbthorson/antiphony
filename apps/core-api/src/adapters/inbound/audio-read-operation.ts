import type { Context } from 'hono';
import type { servicesFor } from '../../composition.js';
import { blobSpaceOf } from '../../lib/blob-space.js';
import { PLAYBACK_URL_TTL_SECONDS } from '../../lib/playback-signature.js';
import {
    type RenditionFormat,
    parseBlobObjectPath,
    renditionMimeType,
    renditionObjectPath,
} from '../../lib/rendition-path.js';

/**
 * Shared audio-read operation: stream one stored blob, or a rendition of it,
 * with single-range support. Called by the public audio proxy
 * (`GET /api/v1/audio`, rest/audio.ts) and by the tenant's own read
 * (`GET /xrpc/dev.antiphony.audio.getAudio`), so the two can't disagree about
 * renditions, ranges or what counts as private.
 *
 * The caller validates the object path and decides `access`; this decides what
 * that access may read:
 *
 *   - `anonymous`: public audio only. Audio stored in a space reads as missing,
 *     so a private blob's existence is never confirmed, and a rendition is
 *     checked against its CANONICAL blob before any rendition read or
 *     transcode, because a rendition object carries no marker of its own.
 *     Responses are `public, immutable` (content-addressed bytes never change).
 *   - `signed`: a playback URL Antiphony minted for this blob, so any
 *     visibility. Cached by this listener only, never past the signature.
 *   - `tenant`: the owning tenant, authenticated by service auth, reading its
 *     own blob (the path was built from its tenancy). Any visibility, and
 *     `no-store`: these are server reads, and nothing should keep a copy on
 *     the way.
 */
export type AudioAccess = { kind: 'anonymous' } | { kind: 'signed'; exp: number } | { kind: 'tenant' };

export interface ServeAudioInput {
    services: ReturnType<typeof servicesFor>;
    /** A validated canonical blob path, `blobs/{originAppId}/{cid}`. */
    objectPath: string;
    format: RenditionFormat | null;
    access: AudioAccess;
    /** The caller's own dialect for "nothing to serve" (REST envelope or XRPC error). */
    notFound: () => Response;
    /** The caller's own dialect for "a path this service doesn't serve". */
    forbidden: () => Response;
}

export async function serveAudio(c: Context, input: ServeAudioInput): Promise<Response> {
    const { services, objectPath, format, access, notFound } = input;
    const mayReadPrivate = access.kind !== 'anonymous';

    // A single `bytes=` range, which is what every audio element sends when
    // seeking. Multi-range (`bytes=0-1,5-6`) is deliberately unsupported: it
    // requires a multipart/byteranges response, no audio client asks for one,
    // and RFC 9110 permits ignoring the header entirely — so an unparseable or
    // multi-range header falls through to a normal 200.
    const range = parseRange(c.req.header('range'));

    // With a format asked for, serve the DERIVED object instead. The path is
    // computed from the source's own tenant and CID — no lookup, no round trip
    // — so a cache hit costs exactly one storage read, which on this path is
    // the whole request.
    //
    // On a MISS, ask the transcode service and read again — see § Transcoding
    // on demand in rest/audio.ts for the abuse bound.
    const servePath = format ? renditionPathFor(objectPath, format) : objectPath;
    if (!servePath) return input.forbidden();

    // A rendition carries no marker, so ask the canonical blob — BEFORE the
    // rendition read, and before a miss can start a transcode of private audio.
    // No canonical blob means nothing to derive from, so nothing to serve.
    if (format && !mayReadPrivate) {
        const canonical = await services.storage.stat(objectPath);
        if (!canonical || blobSpaceOf(canonical.metadata)) return notFound();
    }

    let read = await services.storage.openStream(servePath, range ?? undefined);

    if (!read && format && services.renditionService) {
        const source = parseBlobObjectPath(objectPath);
        // `source` cannot be null here — `renditionPathFor` above returned a
        // path, which means it parsed. Checked anyway rather than asserted,
        // because the alternative is a non-null assertion on the value that
        // composes a storage key.
        if (source) {
            const built = await services.renditionService.ensure({ ...source, format });
            // Re-read rather than trusting the answer. The service writes to R2
            // and we read from R2, so the read is the only thing that actually
            // establishes the rendition is servable — and on a `false` it may
            // still have landed, because our budget elapsing does not cancel
            // the transcode.
            if (built) read = await services.storage.openStream(servePath, range ?? undefined);
        }
    }

    if (!read) return notFound();

    // The canonical object's own metadata says whether it's private, so this
    // costs no extra read. Same 404 as a missing blob: don't confirm it exists.
    if (!format && !mayReadPrivate && blobSpaceOf(read.metadata)) {
        await read.body.cancel().catch(() => undefined);
        return notFound();
    }

    if (access.kind === 'signed') {
        // Private audio, or at least a private URL: cached by this listener only,
        // and never past the signature (a revoked listener's copy expires with it).
        const remaining = Math.max(0, Math.min(PLAYBACK_URL_TTL_SECONDS, access.exp - Math.floor(Date.now() / 1000)));
        c.header('Cache-Control', `private, max-age=${remaining}`);
    } else if (access.kind === 'tenant') {
        c.header('Cache-Control', 'private, no-store');
    } else {
        // Content-addressed: the bytes behind a CID never change, so this is as
        // cacheable as anything gets.
        c.header('Cache-Control', 'public, max-age=31536000, immutable');
    }
    c.header('Accept-Ranges', 'bytes');
    // A rendition's type comes from the FORMAT, not from what the store
    // happens to report. The store's answer is whatever was set when the
    // object was written, and an mp3 served as `application/octet-stream`
    // because a `Content-Type` went missing is exactly the kind of thing
    // Twilio reacts to by playing nothing.
    c.header('Content-Type', format ? renditionMimeType(format) : (read.mimeType ?? 'application/octet-stream'));
    c.header('Content-Length', String(read.size ?? 0));

    if (range && read.totalSize !== undefined) {
        if (range.offset >= read.totalSize) {
            c.header('Content-Range', `bytes */${read.totalSize}`);
            return c.body(null, 416);
        }
        const last = range.offset + (read.size ?? 0) - 1;
        c.header('Content-Range', `bytes ${range.offset}-${Math.max(range.offset, last)}/${read.totalSize}`);
        return c.body(read.body, 206);
    }

    // HEAD must carry the same headers and no body — `<audio>` and Twilio both
    // probe with one before committing to a fetch.
    if (c.req.method === 'HEAD') return c.body(null, 200);

    return c.body(read.body, 200);
}

/**
 * The rendition object path for a canonical blob path, or null if the blob
 * path is not the shape renditions are derived from.
 *
 * Null becomes a 403 rather than a 404, matching the allowlist refusal in the
 * proxy: a path that reaches this point has already passed the `blobs/` prefix
 * and traversal checks, so failing to parse means it is a shape this service
 * does not serve — not an object that is missing.
 */
function renditionPathFor(objectPath: string, format: RenditionFormat): string | null {
    const source = parseBlobObjectPath(objectPath);
    if (!source) return null;
    return renditionObjectPath(source.originAppId, source.cid, format);
}

/**
 * Parse a single-range `Range` header into a byte offset and length.
 *
 * Returns null for anything not understood, which the caller treats as "serve
 * the whole object" — the behaviour RFC 9110 permits and the safest failure
 * mode, since a misparsed range serves the wrong bytes under a 206 that claims
 * they are right.
 *
 * Suffix ranges (`bytes=-500`, meaning the LAST 500 bytes) are not handled
 * here: resolving one needs the object size, which the store has not been asked
 * for yet at this point. They fall through to a 200, which is correct if
 * wasteful, and no audio client this serves emits them.
 */
function parseRange(header: string | undefined): { offset: number; length?: number } | null {
    if (!header) return null;
    const match = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
    if (!match) return null;
    const offset = Number(match[1]);
    if (!Number.isSafeInteger(offset) || offset < 0) return null;
    if (match[2] === '') return { offset };
    const end = Number(match[2]);
    if (!Number.isSafeInteger(end) || end < offset) return null;
    return { offset, length: end - offset + 1 };
}
