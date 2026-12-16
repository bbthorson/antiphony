import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { rateLimit, RATE_LIMITS } from '../../../middleware/rate-limit.js';
import { servicesFor } from '../../../composition.js';
import { errorEnvelope } from '../../../lib/error-envelope.js';
import { playbackVerificationKeys } from '../../../lib/app-config.js';
import { verifyPlayback } from '../../../lib/playback-signature.js';
import { asRenditionFormat, RENDITION_FORMAT_NAMES } from '../../../lib/rendition-path.js';
import { serveAudio } from '../audio-read-operation.js';

/**
 * GET /api/v1/audio?url={encodedAudioUrl}
 *
 * Audio proxy. Validates the referenced object path is one we serve —
 * the content-addressed blob namespace (`blobs/{originAppId}/{cid}`, see
 * lib/blob-path.ts) — and streams the bytes.
 *
 * ## Private audio (specs/spaces.md, Phase 2)
 *
 * Audio uploaded into a space carries that space in its object metadata
 * (lib/blob-space.ts), and plays only with a valid `exp` + `sig`
 * (lib/playback-signature.ts). Without one, private audio reads as 404, the
 * same answer as audio that doesn't exist, so the proxy never confirms that a
 * private blob is there. A rendition is checked against its CANONICAL blob,
 * before any rendition read or transcode, because a rendition object carries no
 * marker of its own. Private responses are `Cache-Control: private` and never
 * outlive the signature; public ones stay `immutable`.
 */

const prefixedPath = (p: string): boolean => p.startsWith('blobs/');

/**
 * Defense-in-depth against path-traversal bypasses. GCS uses a flat
 * namespace so `..` has no special meaning to the storage layer, but a
 * `..`-containing path that passes the prefix check could escape the
 * allowlist in a hypothetical future storage backend that interprets
 * path segments (local filesystem, S3 with simulated directories, etc.).
 * Reject anywhere on the path — `audio/../../secrets` should fail even
 * though it starts with `audio/`.
 */
const hasTraversalSegment = (p: string): boolean =>
    p.split('/').some((seg) => seg === '..');

/**
 * Treat the input as an object path when it is not a recognised URL.
 *
 * Anything with a scheme is rejected outright: a caller passing
 * `https://evil.example/...` must fail the URL parse and NOT then be
 * reinterpreted as a relative path. The allowlist checks below still apply to
 * whatever comes back.
 */
const bareObjectPath = (value: string): string | null => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
    return value.startsWith('/') ? null : value;
};

/**
 * The rate-limit bucket for one audio request: the object being asked for, and
 * the format it is wanted in.
 *
 * ## Why not the client IP
 *
 * Twilio fetches `<Play>` URLs from a small pool of its own addresses, so an
 * IP key puts every concurrent CALL IN THE SYSTEM into a handful of buckets: a
 * busy period throttles live audio, and the thing being limited is unrelated
 * requests colliding rather than anyone abusing anything. Keying on the object
 * bounds what the limit is actually here to bound — repeated demand for the
 * SAME rendition, which on a miss is a repeated ffmpeg transcode.
 *
 * Format is part of the key because the cost is per (object, format): a
 * canonical stream and an mp3 transcode of the same blob are different work.
 *
 * ## Why this returns null so readily
 *
 * It runs BEFORE the handler validates anything, so every input here is
 * hostile until proven otherwise. Anything that is not a well-formed path in
 * the served namespace — junk, traversal, an unknown format — returns null and
 * falls back to the caller's IP bucket. That is the load-bearing half: a key
 * derived from the request has unbounded cardinality, so if arbitrary input
 * could mint a bucket, an attacker would get a fresh limit on every request by
 * varying one character. Only paths this service would actually serve get
 * their own bucket, and `RATE_LIMITS.readAggregate` bounds the rest.
 */
export const audioBucketKey = (c: Context): string | null => {
    const raw = c.req.query('url');
    if (!raw) return null;

    const objectPath =
        servicesFor(c.env as Record<string, unknown> | undefined).storage.extractObjectPath(raw) ??
        bareObjectPath(raw);
    if (!objectPath || !prefixedPath(objectPath) || hasTraversalSegment(objectPath)) return null;

    const requested = c.req.query('format');
    if (requested === undefined) return `audio:canonical:${objectPath}`;
    const format = asRenditionFormat(requested);
    // An unsupported format is a 400 from the handler. Keying it would let a
    // caller mint buckets from the format slot as easily as from the path.
    return format ? `audio:${format}:${objectPath}` : null;
};

const app = new Hono();

// TWO limits, and they are not redundant. The aggregate one is IP-keyed and
// deliberately loose — it exists only because the object-keyed limit below has
// unbounded cardinality and therefore no aggregate bound of its own. The tight
// one is what actually governs demand for a single rendition. Aggregate first,
// so a flood is refused before it costs a second store round trip.
const AudioProxyQuerySchema = z.object({
    url: z.string().min(1, 'Missing "url" query parameter').max(2048, 'Invalid audio URL'),
    format: z.string().max(32).optional(),
    exp: z.string().max(32).optional(),
    sig: z.string().max(512).optional(),
});

app.get(
    '/',
    rateLimit(RATE_LIMITS.readAggregate, { exemptServiceCallers: true }),
    rateLimit(RATE_LIMITS.read, { exemptServiceCallers: true, keyBy: audioBucketKey }),
    async (c) => {
        const parsedQuery = AudioProxyQuerySchema.safeParse({
            url: c.req.query('url') ?? '',
            format: c.req.query('format'),
            exp: c.req.query('exp'),
            sig: c.req.query('sig'),
        });
        if (!parsedQuery.success) {
            return c.json(errorEnvelope(c, parsedQuery.error.issues[0]?.message ?? 'Invalid query parameters'), 400);
        }
        const { url: audioUrl, format: requestedFormat, exp, sig } = parsedQuery.data;

        // Rejected rather than ignored. An unknown format silently serving the
        // canonical webm/opus is the worst available answer for the caller this
        // exists for: Twilio cannot decode it and does not say so — it plays
        // static. A 400 is a caller-fixable error; static is a mystery.
        const format = requestedFormat === undefined ? null : asRenditionFormat(requestedFormat);
        if (requestedFormat !== undefined && format === null) {
            return c.json(
                errorEnvelope(c, `Unsupported format. Supported: ${RENDITION_FORMAT_NAMES.join(', ')}`),
                400,
            );
        }

    // Accept either a full provider URL (what older records carry) or a bare
    // object path. The bare-path form is what `audioPlaybackUrl` now emits, and
    // it is what this endpoint's own OpenAPI description has always claimed to
    // take — the code only ever handled URLs, so this closes that gap rather
    // than widening the contract.
    const services = servicesFor(c.env as Record<string, unknown> | undefined);
    const objectPath = services.storage.extractObjectPath(audioUrl) ?? bareObjectPath(audioUrl);
    if (!objectPath) {
        return c.json(errorEnvelope(c, 'Invalid audio URL'), 400);
    }

    if (!prefixedPath(objectPath) || hasTraversalSegment(objectPath)) {
        return c.json(errorEnvelope(c, 'Forbidden path'), 403);
    }

    // Signed ⇒ Antiphony minted this URL for this canonical blob, so it plays
    // whatever the blob's visibility. Unsigned (or expired) ⇒ public audio only.
    const signed = await verifyPlayback({
        objectPath,
        exp,
        sig,
        publicKeys: playbackVerificationKeys(),
    });

    return serveAudio(c, {
        services,
        objectPath,
        format,
        access: signed ? { kind: 'signed', exp: Number(exp) } : { kind: 'anonymous' },
        notFound: () =>
            c.json(errorEnvelope(c, format ? `No ${format} rendition available for this audio` : 'Audio not found'), 404),
        forbidden: () => c.json(errorEnvelope(c, 'Forbidden path'), 403),
    });
});

/**
 * ## Transcoding on demand — and why an anonymous route may trigger ffmpeg
 *
 * Before the miss path existed, a request for an absent rendition was free: a
 * 404 and nothing else. Now it can start a transcode, on a route with no
 * credential. That deserves stating plainly rather than being left implicit.
 *
 * **The work is bounded by the corpus, not by the request rate.** Renditions
 * are cached, so a given `(cid, format)` costs one ffmpeg run ever — every
 * subsequent request for it is a storage read. And the service refuses any pair
 * whose SOURCE blob does not exist. So the total transcode work a caller can
 * ever cause is `(blobs that exist) × (formats)`, however many requests they
 * send. That is a fundamentally different shape from an open transcoding proxy,
 * which is what the service looked like before it moved behind this route.
 *
 * What remains is a burst: many distinct real CIDs requested at once queues
 * that many transcodes. Two things bound it — `--max-instances` on the service
 * caps concurrent spend, and the per-tenant eager opt-in means the renditions
 * anyone actually plays are already warm, so the lazy path is the tail rather
 * than the norm.
 *
 * **The rate limit here is keyed on the OBJECT, not the client IP** — the
 * change that makes this route safe for telephony.
 *
 * Twilio fetches `<Play>` URLs from a small pool of its own addresses and
 * cannot present a credential (bare `GET`, no headers under our control), so an
 * IP key collapsed every concurrent call in the system into a handful of
 * buckets: a busy period throttled live audio, and no exemption could reach it.
 * `audioBucketKey` keys on `(objectPath, format)` instead, which is also what
 * the limit is actually for — repeated demand for one rendition is a repeated
 * ffmpeg transcode on a miss, while two different calls playing two different
 * clips are not competing for anything.
 *
 * Three properties hold this together, and removing any one breaks it:
 *
 *   1. **Unkeyable input falls back to the IP.** Junk, traversal, and unknown
 *      formats do not mint buckets — otherwise varying one character would
 *      hand an attacker a fresh limit per request.
 *   2. **An IP-keyed aggregate sits above it** (`RATE_LIMITS.readAggregate`,
 *      deliberately loose) because even well-formed keys are unbounded in
 *      number. Object keying bounds per-object cost; that bounds total cost.
 *   3. **Authenticated siblings are exempt** from both, since a peer's entire
 *      traffic shares one address for the same reason Twilio's does.
 *
 * Cost: two store round trips per anonymous request instead of one. Cheap
 * against an R2 read, and far cheaper than a transcode.
 */

export { app as audioRoute };
