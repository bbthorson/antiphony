import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { signPlayback } from '../../../lib/playback-signature.js';
import { signedAudioPlaybackUrl } from '../../../lib/audio-url.js';
import { configureServiceIdentity } from '../../../lib/testing/service-identity.js';
import { generateServiceKey } from '../../../lib/service-key.js';

/**
 * Tests for `GET /api/v1/audio?url=...`.
 *
 * Uses the standard `{success: false, error: {message}, requestId}` error
 * envelope (Phase 4 of envelope standardization).
 */

// StorageService.extractObjectPath + openStream are what the route touches.
// Stubbed at the composition root, which is the seam every binding arrives
// through, so the route sees these and reaches no store.
const extractObjectPath = vi.fn();
const openStream = vi.fn();
/** The canonical blob's metadata, asked for before serving a rendition unsigned. */
const stat = vi.fn();

/**
 * `undefined` by default, so the existing cases describe a deployment with no
 * transcode backend — which is a supported state, and the one where a missing
 * rendition is simply a 404. The miss-path suite sets it.
 */
let renditionService: { ensure: (r: unknown) => Promise<boolean> } | undefined;

vi.mock('../../../composition.js', () => ({
    servicesFor: () => ({
        storage: {
            extractObjectPath: (url: string) => extractObjectPath(url),
            openStream: (path: string, range?: unknown) => openStream(path, range),
            stat: (path: string) => stat(path),
        },
    // The rate-limit middleware resolves its store from here. Under limit on
    // every hit: these suites assert route behaviour, not rate-limit policy
    // (that is middleware/rate-limit-policy.test.ts).
    rateLimitStore: { hit: async () => 'under' as const },
    renditionService,
    }),
}));

/** A `BlobRead` over fixed bytes, for the streaming assertions below. */
function read(bytes: number[], over: Record<string, unknown> = {}) {
    return {
        body: new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(bytes));
                controller.close();
            },
        }),
        size: bytes.length,
        totalSize: bytes.length,
        mimeType: 'audio/webm',
        ...over,
    };
}

process.env.LOG_LEVEL = 'silent';

const { app } = await import('../../../app.js');

describe('GET /api/v1/audio', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it('returns 400 when `url` query param is missing', async () => {
        const res = await app().request('/api/v1/audio');
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body).toMatchObject({
            success: false,
            error: { message: 'Missing "url" query parameter' },
        });
    });

    it('returns 400 when the URL does not match a known storage format', async () => {
        extractObjectPath.mockReturnValue(null);
        const res = await app().request('/api/v1/audio?url=https://elsewhere.example.com/foo.mp3');
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body).toMatchObject({
            success: false,
            error: { message: 'Invalid audio URL' },
        });
    });

    it('returns 403 when the extracted path is outside the blobs/ namespace', async () => {
        extractObjectPath.mockReturnValue('secrets/keys.json');
        const res = await app().request('/api/v1/audio?url=https://example.com/secrets/keys.json');
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body).toMatchObject({
            success: false,
            error: { message: 'Forbidden path' },
        });
    });

    it('returns 403 for legacy (pre-blobs) storage prefixes', async () => {
        // `audio/`, `prompts/`, and `replies/` were the Vox Pop-era layout;
        // the served namespace is content-addressed `blobs/` only.
        for (const path of ['audio/user-1/file.webm', 'prompts/p1.webm', 'replies/p1/u1.webm']) {
            extractObjectPath.mockReturnValue(path);
            const res = await app().request(
                '/api/v1/audio?url=' +
                    encodeURIComponent(`https://storage.googleapis.com/bucket/${path}`),
            );
            expect(res.status).toBe(403);
        }
    });

    it('returns 403 for path-traversal attempts even when the prefix matches', async () => {
        // `blobs/..` passes the `startsWith('blobs/')` check but escapes
        // the allowlist conceptually. Defense-in-depth — GCS's flat
        // namespace makes this non-exploitable, but a future storage
        // backend that interprets path segments (filesystem, etc.)
        // shouldn't be able to bypass the allowlist.
        extractObjectPath.mockReturnValue('blobs/../secrets/keys.json');
        const res = await app().request(
            '/api/v1/audio?url=' +
                encodeURIComponent('https://storage.googleapis.com/bucket/blobs/../secrets/keys.json'),
        );
        expect(res.status).toBe(403);
    });

    it('streams the bytes for a valid blobs/ path', async () => {
        // Was a 302 to a signed GCS URL. It now serves the bytes: R2 bindings
        // cannot mint presigned URLs, and streaming is the better shape anyway
        // (no credential, no expiry, free egress, working range requests).
        extractObjectPath.mockReturnValue('blobs/app-1/bafyreicid');
        openStream.mockResolvedValue(read([1, 2, 3, 4]));

        const res = await app().request(
            '/api/v1/audio?url=' +
                encodeURIComponent('https://storage.googleapis.com/bucket/blobs/app-1/bafyreicid'),
        );

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('audio/webm');
        expect(res.headers.get('content-length')).toBe('4');
        expect(res.headers.get('accept-ranges')).toBe('bytes');
        // Content-addressed, so the bytes behind a CID never change. The signed
        // URL could only ever be `private, max-age=3000` because it expired.
        expect(res.headers.get('cache-control')).toContain('immutable');
        expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([1, 2, 3, 4]);
    });

    it('accepts a bare object path, not just a provider URL', async () => {
        // What `audioPlaybackUrl` now emits, and what this endpoint's OpenAPI
        // description always claimed to take.
        extractObjectPath.mockReturnValue(null);
        openStream.mockResolvedValue(read([9]));

        const res = await app().request(
            '/api/v1/audio?url=' + encodeURIComponent('blobs/app-1/bafyreicid'),
        );
        expect(res.status).toBe(200);
        expect(openStream).toHaveBeenCalledWith('blobs/app-1/bafyreicid', undefined);
    });

    it('rejects a foreign URL rather than reinterpreting it as a path', async () => {
        // The bare-path fallback must not become an SSRF hole: anything with a
        // scheme fails the URL parse and must NOT then be read as relative.
        extractObjectPath.mockReturnValue(null);
        const res = await app().request(
            '/api/v1/audio?url=' + encodeURIComponent('https://evil.example/blobs/app-1/cid'),
        );
        expect(res.status).toBe(400);
        expect(openStream).not.toHaveBeenCalled();
    });

    it('serves a 206 with Content-Range for a ranged request', async () => {
        extractObjectPath.mockReturnValue('blobs/app-1/bafyreicid');
        openStream.mockResolvedValue(read([20, 30], { size: 2, totalSize: 5 }));

        const res = await app().request(
            '/api/v1/audio?url=' + encodeURIComponent('blobs/app-1/bafyreicid'),
            { headers: { range: 'bytes=1-2' } },
        );

        expect(res.status).toBe(206);
        expect(res.headers.get('content-range')).toBe('bytes 1-2/5');
        expect(openStream).toHaveBeenCalledWith('blobs/app-1/bafyreicid', {
            offset: 1,
            length: 2,
        });
    });

    it('returns 416 Range Not Satisfiable when range offset >= totalSize', async () => {
        extractObjectPath.mockReturnValue('blobs/app-1/bafyreicid');
        openStream.mockResolvedValue(read([], { size: 0, totalSize: 5 }));

        const res = await app().request(
            '/api/v1/audio?url=' + encodeURIComponent('blobs/app-1/bafyreicid'),
            { headers: { range: 'bytes=10-20' } },
        );

        expect(res.status).toBe(416);
        expect(res.headers.get('content-range')).toBe('bytes */5');
    });

    it('ignores an unparseable Range header and serves the whole object', async () => {
        // RFC 9110 permits ignoring a Range we do not understand, and that is
        // the safe failure: a misparsed range serves the wrong bytes under a
        // 206 claiming they are right.
        extractObjectPath.mockReturnValue('blobs/app-1/bafyreicid');
        openStream.mockResolvedValue(read([1, 2, 3]));

        const res = await app().request(
            '/api/v1/audio?url=' + encodeURIComponent('blobs/app-1/bafyreicid'),
            { headers: { range: 'bytes=0-1,5-6' } },
        );
        expect(res.status).toBe(200);
        expect(openStream).toHaveBeenCalledWith('blobs/app-1/bafyreicid', undefined);
    });

    it('returns 404 when the object does not exist', async () => {
        extractObjectPath.mockReturnValue('blobs/app-1/bafyreimissing');
        openStream.mockResolvedValue(null);

        const res = await app().request(
            '/api/v1/audio?url=' + encodeURIComponent('blobs/app-1/bafyreimissing'),
        );

        expect(res.status).toBe(404);
        const body = await res.json();
        expect(body).toMatchObject({
            success: false,
            error: { message: 'Audio not found' },
        });
    });
});

describe('GET /api/v1/audio?format= — derived renditions', () => {
    beforeEach(() => {
        // Reset first — the suite above resets in its own `beforeEach`, and a
        // describe-level hook here REPLACES nothing, it just runs after. Call
        // counts leak between cases without this.
        vi.resetAllMocks();
        extractObjectPath.mockReturnValue('blobs/app-1/bafyreicid');
        // The canonical blob exists and is public.
        stat.mockResolvedValue({});
    });

    it('serves the derived object, not the canonical one', async () => {
        openStream.mockResolvedValue(read([1, 2, 3], { mimeType: 'audio/mpeg' }));

        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=mp3');

        expect(res.status).toBe(200);
        // The path is derived from the source's own tenant and CID — no lookup,
        // which on a cache hit is the whole request.
        expect(openStream).toHaveBeenCalledWith('renditions/app-1/bafyreicid.mp3', undefined);
    });

    it('leaves the canonical path untouched when no format is asked for', async () => {
        openStream.mockResolvedValue(read([1, 2, 3]));

        await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid');

        expect(openStream).toHaveBeenCalledWith('blobs/app-1/bafyreicid', undefined);
    });

    it('types the response from the FORMAT, not from the store', async () => {
        // The store reports whatever was set when the object was written. An
        // mp3 served as application/octet-stream because a Content-Type went
        // missing is the kind of thing Twilio answers by playing nothing.
        openStream.mockResolvedValue(read([1, 2, 3], { mimeType: undefined }));

        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=mp3');

        expect(res.headers.get('content-type')).toBe('audio/mpeg');
    });

    it('400s an unsupported format rather than serving the canonical bytes', async () => {
        // Falling back to webm/opus is the worst available answer for the one
        // caller this exists for: Twilio cannot decode it and does not say so.
        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=wav');

        expect(res.status).toBe(400);
        expect((await res.json()).error.message).toMatch(/Unsupported format/);
        expect(openStream).not.toHaveBeenCalled();
    });

    it('does not let a format value reach the storage key as caller bytes', async () => {
        const res = await app().request(
            '/api/v1/audio?url=blobs/app-1/bafyreicid&format=' + encodeURIComponent('mp3 -f concat'),
        );

        expect(res.status).toBe(400);
        expect(openStream).not.toHaveBeenCalled();
    });

    it('404s a missing rendition with a message that names the format', async () => {
        // Until the transcode service lands, a miss is the honest answer for
        // anything not pre-warmed — and the message has to distinguish "this
        // audio does not exist" from "this audio has no mp3 yet".
        openStream.mockResolvedValue(null);

        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=mp3');

        expect(res.status).toBe(404);
        expect((await res.json()).error.message).toMatch(/no mp3 rendition/i);
    });

    it('still refuses a path outside the served namespace', async () => {
        extractObjectPath.mockReturnValue('secrets/keys.json');

        const res = await app().request('/api/v1/audio?url=x&format=mp3');

        expect(res.status).toBe(403);
        expect(openStream).not.toHaveBeenCalled();
    });

    it('serves a range from the rendition, not from the source', async () => {
        openStream.mockResolvedValue(
            read([2, 3], { size: 2, totalSize: 9, mimeType: 'audio/mpeg' }),
        );

        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=mp3', {
            headers: { range: 'bytes=1-2' },
        });

        expect(res.status).toBe(206);
        expect(openStream).toHaveBeenCalledWith('renditions/app-1/bafyreicid.mp3', {
            offset: 1,
            length: 2,
        });
    });
});

describe('GET /api/v1/audio?format= — transcode on miss', () => {
    const ensure = vi.fn();

    beforeEach(() => {
        vi.resetAllMocks();
        extractObjectPath.mockReturnValue('blobs/app-1/bafyreicid');
        stat.mockResolvedValue({});
        renditionService = { ensure: (r: unknown) => ensure(r) };
    });

    afterEach(() => {
        renditionService = undefined;
    });

    it('asks the service on a miss, then serves the built rendition', async () => {
        openStream.mockResolvedValueOnce(null); // the miss
        ensure.mockResolvedValue(true);
        openStream.mockResolvedValueOnce(read([1, 2, 3], { mimeType: 'audio/mpeg' })); // the re-read

        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=mp3');

        expect(res.status).toBe(200);
        // The tenant and CID come from the SOURCE path, not from the caller's
        // query string — that is what keeps the request tenant-scoped.
        expect(ensure).toHaveBeenCalledWith({
            originAppId: 'app-1',
            cid: 'bafyreicid',
            format: 'mp3',
        });
        expect(openStream).toHaveBeenCalledTimes(2);
    });

    it('re-reads rather than trusting the answer', async () => {
        // The service writes to R2 and we read from R2, so only the read
        // establishes that the rendition is servable.
        openStream.mockResolvedValueOnce(null);
        ensure.mockResolvedValue(true);
        openStream.mockResolvedValueOnce(null); // built, but somehow still unreadable

        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=mp3');

        expect(res.status).toBe(404);
    });

    it('404s without a second read when the service declines', async () => {
        openStream.mockResolvedValueOnce(null);
        ensure.mockResolvedValue(false);

        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=mp3');

        expect(res.status).toBe(404);
        expect(openStream).toHaveBeenCalledTimes(1);
    });

    it('never asks the service on a HIT', async () => {
        // The cache hit is the whole request on this path. A service call there
        // would put a network round trip in front of every warm rendition.
        openStream.mockResolvedValue(read([1, 2, 3], { mimeType: 'audio/mpeg' }));

        await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=mp3');

        expect(ensure).not.toHaveBeenCalled();
    });

    it('never asks the service for the CANONICAL object', async () => {
        // Only derived objects are buildable. A missing canonical blob is a
        // missing blob — there is nothing to transcode it from.
        openStream.mockResolvedValue(null);

        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid');

        expect(res.status).toBe(404);
        expect(ensure).not.toHaveBeenCalled();
    });

    it('404s a miss with no backend configured, and asks nothing', async () => {
        // A deployment that pre-warms every rendition it needs wants exactly
        // this: serve what exists, refuse the rest, transcode nothing.
        renditionService = undefined;
        openStream.mockResolvedValue(null);

        const res = await app().request('/api/v1/audio?url=blobs/app-1/bafyreicid&format=mp3');

        expect(res.status).toBe(404);
        expect(ensure).not.toHaveBeenCalled();
    });
});

describe('GET /api/v1/audio — private audio in a space', () => {
    const PATH = 'blobs/app-1/bafyreicid';
    const PRIVATE = { 'antiphony-space': 'game.bardcast.space.campaign/thornwood' };
    const now = () => Math.floor(Date.now() / 1000);
    let identity: Awaited<ReturnType<typeof configureServiceIdentity>>;
    const signed = async (exp = now() + 3600, path = PATH, privateKeyHex = identity.key.privateKeyHex) =>
        `/api/v1/audio?url=${encodeURIComponent(PATH)}&exp=${exp}&sig=${await signPlayback(path, exp, privateKeyHex)}`;

    beforeEach(async () => {
        vi.resetAllMocks();
        extractObjectPath.mockReturnValue(null);
        identity = await configureServiceIdentity();
    });
    afterEach(() => {
        identity.restore();
        delete process.env.ANTIPHONY_SERVICE_PREVIOUS_PUBLIC_KEY;
        delete process.env.ANTIPHONY_PLAYBACK_SECRET;
        renditionService = undefined;
    });

    it('404s private audio without a signature, as if it did not exist, and drops the stream', async () => {
        const cancel = vi.fn(async () => undefined);
        const r = read([1, 2, 3], { metadata: PRIVATE });
        openStream.mockResolvedValue({ ...r, body: { cancel } });

        const res = await app().request(`/api/v1/audio?url=${encodeURIComponent(PATH)}`);

        expect(res.status).toBe(404);
        expect((await res.json()).error.message).toBe('Audio not found');
        expect(cancel).toHaveBeenCalled();
    });

    it('serves it with a valid signature, privately and never past the signature', async () => {
        openStream.mockResolvedValue(read([1, 2, 3], { metadata: PRIVATE }));

        const res = await app().request(await signed(now() + 600));

        expect(res.status).toBe(200);
        const cache = res.headers.get('cache-control')!;
        expect(cache).toMatch(/^private, max-age=\d+$/);
        expect(Number(cache.split('=')[1])).toBeLessThanOrEqual(600);
        expect(cache).not.toContain('immutable');
    });

    it('refuses an expired, tampered, or other-object signature', async () => {
        // A fresh stream per request: one shared stream is consumed by the first
        // request that serves it, so a regression that let a bad signature
        // through would surface as a 500 rather than as the 200 it really is.
        openStream.mockImplementation(async () => read([1, 2, 3], { metadata: PRIVATE }));
        const good = await signed();

        expect((await app().request(await signed(now() - 1))).status).toBe(404);
        // Flip the first character to a different one: always writing 'A' left the signature
        // intact whenever it already began with 'A' (1 run in 64), which then served the audio.
        const tampered = good.replace(/sig=(.)/, (_, c: string) => `sig=${c === 'A' ? 'B' : 'A'}`);
        expect((await app().request(tampered)).status).toBe(404);
        expect((await app().request(await signed(now() + 600, 'blobs/app-1/other'))).status).toBe(404);
    });

    it('plays the URL hydration mints, and nothing once its signature is stripped', async () => {
        // The minting side (lib/audio-url.ts) and the checking side (this
        // route) each have their own tests, built from separately constructed
        // inputs. This is the one that holds them to each other: a change to
        // how either derives the signed path breaks it.
        const minted = new URL((await signedAudioPlaybackUrl('app-1', 'bafyreicid'))!);
        expect(minted.searchParams.get('url')).toBe(PATH);

        openStream.mockImplementation(async () => read([1, 2, 3], { metadata: PRIVATE }));
        expect((await app().request(`${minted.pathname}${minted.search}`)).status).toBe(200);

        minted.searchParams.delete('sig');
        minted.searchParams.delete('exp');
        expect((await app().request(`${minted.pathname}${minted.search}`)).status).toBe(404);
    });

    it('refuses everything private when the deployment has no service key to verify with', async () => {
        const url = await signed();
        delete process.env.ANTIPHONY_SERVICE_PUBLIC_KEY;
        openStream.mockResolvedValue(read([1, 2, 3], { metadata: PRIVATE }));

        expect((await app().request(url)).status).toBe(404);
    });

    it('refuses a URL signed by a key it does not publish', async () => {
        const stranger = await generateServiceKey();
        openStream.mockImplementation(async () => read([1, 2, 3], { metadata: PRIVATE }));

        expect((await app().request(await signed(now() + 600, PATH, stranger.privateKeyHex))).status).toBe(404);
    });

    it('plays a URL signed by the previous key while a rotation is configured', async () => {
        const previous = await generateServiceKey();
        openStream.mockImplementation(async () => read([1, 2, 3], { metadata: PRIVATE }));
        const url = await signed(now() + 600, PATH, previous.privateKeyHex);

        expect((await app().request(url)).status).toBe(404);
        process.env.ANTIPHONY_SERVICE_PREVIOUS_PUBLIC_KEY = previous.publicKeyMultibase;
        expect((await app().request(url)).status).toBe(200);
    });

    it('still plays an outstanding v1 URL while the legacy secret is set, and not after', async () => {
        const secret = 'test-playback-secret-0123456789abcdef';
        const exp = now() + 600;
        const hmac = await crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(secret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign'],
        );
        const raw = new Uint8Array(
            await crypto.subtle.sign('HMAC', hmac, new TextEncoder().encode(`antiphony-playback-v1\n${PATH}\n${exp}`)),
        );
        const sig = Buffer.from(raw).toString('base64url');
        const url = `/api/v1/audio?url=${encodeURIComponent(PATH)}&exp=${exp}&sig=${sig}`;
        openStream.mockImplementation(async () => read([1, 2, 3], { metadata: PRIVATE }));

        expect((await app().request(url)).status).toBe(404);
        process.env.ANTIPHONY_PLAYBACK_SECRET = secret;
        expect((await app().request(url)).status).toBe(200);
    });

    it('checks the canonical blob before reading or building a rendition', async () => {
        const ensure = vi.fn();
        renditionService = { ensure };
        stat.mockResolvedValue({ metadata: PRIVATE });

        const res = await app().request(`/api/v1/audio?url=${encodeURIComponent(PATH)}&format=mp3`);

        expect(res.status).toBe(404);
        expect(stat).toHaveBeenCalledWith(PATH);
        expect(openStream).not.toHaveBeenCalled();
        expect(ensure).not.toHaveBeenCalled();
    });

    it('lets a signed URL ask for a rendition without asking the canonical blob', async () => {
        openStream.mockResolvedValue(read([1, 2, 3], { mimeType: 'audio/mpeg' }));

        const res = await app().request(`${await signed()}&format=mp3`);

        expect(res.status).toBe(200);
        expect(stat).not.toHaveBeenCalled();
        expect(openStream).toHaveBeenCalledWith('renditions/app-1/bafyreicid.mp3', undefined);
        expect(res.headers.get('cache-control')).toMatch(/^private/);
    });

    it('leaves public audio public and immutable', async () => {
        openStream.mockResolvedValue(read([1, 2, 3]));

        const res = await app().request(`/api/v1/audio?url=${encodeURIComponent(PATH)}`);

        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    });
});
