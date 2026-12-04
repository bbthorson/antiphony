import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../outbound/postgres/testing/pglite.js';
import { createFakeBucket } from '../../outbound/r2/testing/fake-bucket.js';

/**
 * End-to-end integration test for audio processing: drives the REAL
 * create → dispatch (inline stub) → hydrate pipeline through the actual
 * services and the Postgres + R2 bindings. No service-layer mock — this proves
 * the wiring the unit tests cannot:
 *   - create stamps the initial processing state on the record,
 *   - inline dispatch runs the stub providers,
 *   - the transcript enrichment is written under the post's StrongRef,
 *   - hydration surfaces per-stage status and swaps playback to the denoised
 *     variant.
 *
 * ## It runs against a real database
 *
 * PGlite (real PostgreSQL 18, in-process) applying the shipped
 * `migrations/0001_initial_schema.sql`, and the in-memory `R2BucketLike` the R2 binding suites
 * already use. Nothing here is a stand-in for the store any more: the SQL runs
 * against a real planner, and the only fakes left are the two things this test
 * is not about — the processing providers (stubs, by env flag, exactly as in
 * production dev) and the app-DID document.
 */

/** The database and bucket for the current test; bound into the request env. */
let db: TestDatabase;
let bucket: ReturnType<typeof createFakeBucket>;

/**
 * The composition root builds its SQL client from `DATABASE_URL` via
 * `neonSqlClient`. Point that at PGlite instead: everything above it — the
 * Postgres bindings, the service graph, the routes — stays real, which is the
 * whole point of composing through the root rather than mocking it.
 */
vi.mock('../../outbound/postgres/client.js', () => ({
    neonSqlClient: () => db,
}));

vi.mock('../../../lib/idempotency.js', () => ({
    checkIdempotency: vi.fn(async () => null),
    saveIdempotencyResult: vi.fn(async () => undefined),
    // Called on every failure path of a create; a mock without it turns a
    // domain error into a 500.
    releaseIdempotencyClaim: vi.fn(async () => undefined),
    IdempotencyInProgressError: class extends Error {},
}));

vi.mock('../../../middleware/rate-limit.js', () => ({
    RATE_LIMITS: { read: {}, write: {}, readAggregate: {}, writeAggregate: {}, expensive: {}, hourly: {} },
    rateLimit: () => async (_c: unknown, next: () => Promise<void>) => { await next(); },
    actingActorKey: () => 'actor',
    readCallerKey: () => 'actor',
}));

const TENANT_DID = 'did:web:test-app.example';
process.env.LOG_LEVEL = 'silent';
process.env.ANTIPHONY_PROCESSING_INLINE = 'true';
process.env.ANTIPHONY_PUBLIC_BASE_URL = 'https://api.test';

const BUCKET_NAME = 'antiphony-r2-bucket';

/** The bindings a Worker would receive, assembled per request. */
const bindings = () => ({
    DATABASE_URL: 'postgresql://pglite/antiphony',
    BLOBS: bucket,
    ANTIPHONY_R2_BUCKET: BUCKET_NAME,
});

/** The proxy URL a hydrated embed should carry for a blob under this tenant. */
const proxyUrl = (cid: string) =>
    `https://api.test/api/v1/audio?url=${encodeURIComponent(`blobs/${TENANT_DID}/${cid}`)}`;

const { app } = await import('../../../app.js');
const { cidForBytes } = await import('../../../lib/cid.js');
const { seedTestTenant, testAuthHeader } = await import('../../../lib/testing/test-auth.js');

await seedTestTenant(TENANT_DID);

/** The original audio, seeded into the bucket and read by the denoise stage. */
const BLOB_BYTES = new Uint8Array([1, 2, 3, 4]);

const ORIGINAL_LINK = 'bafkreioriginalaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EMBED = {
    $type: 'dev.antiphony.embed.audio',
    audio: { $type: 'blob', ref: { $link: ORIGINAL_LINK }, mimeType: 'audio/webm', size: 2048 },
    durationMs: 4200,
};

async function authHeaders(method: string, path: string): Promise<Record<string, string>> {
    return {
        Authorization: await testAuthHeader(TENANT_DID, method, path, { aud: 'did:web:api.test' }),
        'x-antiphony-acting-actor': 'u1',
        'Content-Type': 'application/json',
    };
}

// The bindings go in as the request env, the way a Worker delivers them —
// `app()` is the same factory production uses and holds no store of its own.
async function createPost(body: Record<string, unknown>): Promise<string> {
    const res = await app().request(
        '/api/v1/posts',
        { method: 'POST', headers: await authHeaders('POST', '/api/v1/posts'), body: JSON.stringify(body) },
        bindings(),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { postId: string } }).data.postId;
}

async function getPost(postId: string) {
    const path = `/api/v1/posts/${postId}`;
    const res = await app().request(
        path,
        { headers: await authHeaders('GET', path) },
        bindings(),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { embed?: Record<string, unknown> } }).data;
}

describe('POST /api/v1/posts — audio processing', () => {
    // Provider selection is env-driven, so env is test state. `ELEVENLABS_API_KEY`
    // must be cleared alongside the stub flag: the "no provider ⇒ skipped" test
    // below runs with the stub OFF, so a real key in the developer's shell would
    // both break the assertion AND fire a live, billed API call from the suite.
    const providerEnv = ['ANTIPHONY_PROCESSING_STUB', 'ELEVENLABS_API_KEY'] as const;
    const savedEnv: Record<string, string | undefined> = {};

    beforeAll(async () => {
        db = await createTestDatabase();
    });
    afterAll(async () => {
        await db.close();
    });

    beforeEach(async () => {
        await db.truncate();
        bucket = createFakeBucket();
        await bucket.put(`blobs/${TENANT_DID}/${ORIGINAL_LINK}`, BLOB_BYTES, {
            httpMetadata: { contentType: 'audio/webm' },
        });
        for (const key of providerEnv) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
    });
    afterEach(() => {
        for (const key of providerEnv) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
    });

    it('runs transcribe + denoise inline and surfaces them on the view', async () => {
        process.env.ANTIPHONY_PROCESSING_STUB = 'true';
        const postId = await createPost({
            text: 'hello world',
            embed: EMBED,
            processing: { transcribe: true, denoise: true },
        });

        const data = await getPost(postId);
        expect(data.embed?.processing).toEqual({ transcribe: 'ready', denoise: 'ready' });
        // The stub transcript was lifted onto the embed.
        expect((data.embed?.transcript as { text?: string })?.text).toBe('[stub transcript]');
        // Playback resolves to the DENOISED variant's content-addressed blob.
        const denoisedCid = await cidForBytes(BLOB_BYTES);
        expect(data.embed?.url).toBe(proxyUrl(denoisedCid));
    });

    it('marks a requested stage skipped when the deployment has no provider', async () => {
        // STUB unset ⇒ no providers ⇒ transcribe unavailable.
        const postId = await createPost({
            text: 'hello world',
            embed: EMBED,
            processing: { transcribe: true },
        });

        const data = await getPost(postId);
        expect(data.embed?.processing).toEqual({ transcribe: 'skipped' });
        expect(data.embed?.transcript).toBeUndefined();
        // No denoise ⇒ playback stays on the original audio.
        expect(data.embed?.url).toBe(proxyUrl(ORIGINAL_LINK));
    });

    it('leaves posts without a processing opt-in completely unchanged', async () => {
        process.env.ANTIPHONY_PROCESSING_STUB = 'true';
        const postId = await createPost({ text: 'hello world', embed: EMBED });

        const data = await getPost(postId);
        expect(data.embed?.processing).toBeUndefined();
        expect(data.embed?.transcript).toBeUndefined();
        expect(data.embed?.url).toBe(proxyUrl(ORIGINAL_LINK));
    });
});
