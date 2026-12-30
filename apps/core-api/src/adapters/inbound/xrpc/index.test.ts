import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Route tests for the XRPC surface at `/xrpc/*`.
 *
 * The domain service is mocked — what these cover is the adapter's job: the
 * error dialect, the auth/tenancy gating it shares with REST, and the
 * translation between method NSIDs and domain calls.
 *
 * The load-bearing group is "error dialect": the whole point of the middleware
 * refactor behind this surface is that one auth failure renders two ways
 * depending on which adapter it happened under. Those tests assert both sides
 * of that, including that REST did not change.
 */

// Handlers resolve services through the composition root rather than importing
// a module-scoped singleton — a Worker gets its bindings on `env`, so
// module-load construction is not available there.
const audioPostService = {
    createPost: vi.fn(),
    getPostView: vi.fn(),
    getPostViewByUri: vi.fn(),
    getPostViews: vi.fn(),
    getReplies: vi.fn(),
    getPostsForAuthor: vi.fn(),
    getRepliesByRootAuthor: vi.fn(),
    getPublicPostRecord: vi.fn(),
    hydratePublicPost: vi.fn(),
    getPublicReplies: vi.fn(),
    setProcessing: vi.fn(),
};
const remotePostService = {
    get: vi.fn(),
    hydrate: vi.fn(),
};
const postDeletionService = {
    deletePost: vi.fn(),
    eraseAuthor: vi.fn(),
    getDeletedPost: vi.fn(),
};
const spaceService = {
    getSpace: vi.fn(),
    putSpace: vi.fn(),
};
const didRegistryService = {
    get: vi.fn(),
};
const storage = {
    stat: vi.fn(),
    uploadFile: vi.fn(),
    openStream: vi.fn(),
};
/** Set per test that needs on-demand renditions; `servicesFor` reads it per request. */
let renditionService: { ensure: ReturnType<typeof vi.fn> } | undefined;

/**
 * An in-memory `IdempotencyStore` with the port's real semantics (atomic claim,
 * settle replays, release deletes), so the createPost suites below exercise the
 * real `lib/idempotency.ts` id derivation rather than a mock of it. `ids` lists
 * every id claimed, in order.
 */
const idempotencyRecords = new Map<string, { status: 'processing' | 'done'; response?: unknown }>();
const idempotencyStore = {
    claim: vi.fn(async (id: string) => {
        const found = idempotencyRecords.get(id);
        if (!found) {
            idempotencyRecords.set(id, { status: 'processing' });
            return 'claimed' as const;
        }
        return found.status === 'done' ? { replay: found.response } : ('in-progress' as const);
    }),
    settle: vi.fn(async (id: string, response: unknown) => {
        idempotencyRecords.set(id, { status: 'done', response });
    }),
    release: vi.fn(async (id: string) => {
        if (idempotencyRecords.get(id)?.status === 'processing') idempotencyRecords.delete(id);
    }),
};

const getBlobSpace = vi.fn();
/** What the rate-limit store answers. `under` except in the over-limit case. */
let rateLimitVerdict: 'under' | 'over' = 'under';
const rateLimitKeys: string[] = [];

import { ServiceError } from 'shared/errors';
import { REMOTE_POST_DELETED, REMOTE_POST_NOT_FOUND } from '@antiphony/core/services/remote-posts';
import type { AtprotoServiceAuthResult } from '../../../lib/atproto-service-auth.js';
import { configureServiceIdentity } from '../../../lib/testing/service-identity.js';

const TENANT_DID = 'did:web:test-app.example';
const SERVICE_TOKEN = 'svc-tok-abcdefghijklmnopqrstuvwxyz012345';

const verifyAtprotoServiceAuthMock = vi.fn(async (token: string): Promise<AtprotoServiceAuthResult> => {
    if (token === SERVICE_TOKEN) {
        return {
            ok: true,
            iss: TENANT_DID,
            claims: { iss: TENANT_DID, aud: 'did:web:api.antiphony.test', exp: 9999999999 },
        };
    }
    return { ok: false, reason: 'malformed-token' };
});
vi.mock('../../../lib/atproto-service-auth.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../lib/atproto-service-auth.js')>()),
    verifyAtprotoServiceAuth: verifyAtprotoServiceAuthMock,
}));

vi.mock('../../../composition.js', () => ({
    servicesFor: () => ({
        audioPostService,
        remotePostService,
        postDeletionService,
        spaceService,
        didRegistryService,
        storage,
        renditionService,
        idempotencyStore,
        audioPostDeps: { getBlobSpace },
        tenantService: {
            find: async (did: string) =>
                did === TENANT_DID
                    ? { did, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' }
                    : null,
        },
        rateLimitStore: {
            hit: async (key: string) => {
                rateLimitKeys.push(key);
                return rateLimitVerdict;
            },
        },
    }),
}));

vi.mock('../../../lib/app-did.js', () => ({
    getAppDid: () => TENANT_DID,
}));

process.env.LOG_LEVEL = 'silent';
process.env.ANTIPHONY_ALLOWED_APP_DIDS = TENANT_DID;
// Needed by `audioPlaybackUrl`; without it the helper returns null by design.
process.env.ANTIPHONY_PUBLIC_BASE_URL = 'https://api.antiphony.test';

const { app } = await import('../../../app.js');

const VIEW = {
    uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/p1',
    cid: 'bafypost1',
    kind: 'prompt' as const,
    authorId: 'u1',
    record: { text: 'hi', createdAt: new Date('2026-06-26T00:00:00Z') },
    viewer: { isAuthor: true, canReply: true },
};

const REPLY = {
    ...VIEW,
    uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/r1',
    cid: 'bafyreply1',
    kind: 'reply' as const,
};

function asView(v: unknown) {
    return v as Awaited<ReturnType<typeof audioPostService.getPostView>>;
}

/** Authenticated as an app, asserting an acting end user. */
function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
        Authorization: `Bearer ${SERVICE_TOKEN}`,
        'x-antiphony-acting-actor': 'u1',
        ...extra,
    };
}

/** Authenticated as an app with no acting actor — a viewer-less read. */
function anonHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${SERVICE_TOKEN}` };
}

beforeEach(() => {
    rateLimitKeys.length = 0;
    vi.clearAllMocks();
    idempotencyRecords.clear();
});

// ---------------------------------------------------------------------------

describe('error dialect', () => {
    it('renders an auth failure as XRPC { error, message }, not the REST envelope', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.getPlaybackUrl?cid=bafy1');

        expect(res.status).toBe(401);
        const body = await res.json();
        expect(body).toEqual({
            error: 'AuthenticationRequired',
            message: 'Authentication required',
        });
        // The distinction that matters to a client: `error` is a string here
        // and an object under REST. Parsing one as the other silently fails.
        expect(typeof body.error).toBe('string');
        expect(body.success).toBeUndefined();
    });

    it('renders a missing acting actor on a procedure as AuthenticationRequired', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: { Authorization: `Bearer ${SERVICE_TOKEN}`, 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'hi' }),
        });

        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({
            error: 'AuthenticationRequired',
            message: 'X-Antiphony-Acting-Actor header required for this endpoint',
        });
    });

    it('maps a domain 403 to Forbidden', async () => {
        const { ForbiddenError } = await import('shared/errors');
        vi.mocked(audioPostService.setProcessing).mockRejectedValueOnce(
            new ForbiddenError('Not the post author'),
        );

        const res = await app().request('/xrpc/dev.antiphony.audio.reprocessPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ id: 'p1', processing: { transcribe: true } }),
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'Forbidden', message: 'Not the post author' });
    });

    it('maps an unknown throw to InternalServerError without leaking internals', async () => {
        vi.mocked(audioPostService.getPostView).mockRejectedValueOnce(
            new Error('database exploded: connection string postgres://user:pw@host'),
        );

        const res = await app().request('/xrpc/dev.antiphony.audio.getPost?id=p1', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(500);
        const body = await res.json();
        expect(body.error).toBe('InternalServerError');
        expect(body.message).toBe('An unexpected error occurred');
        expect(JSON.stringify(body)).not.toContain('postgres://');
    });

    it('renders a malformed JSON body as InvalidRequest', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: '{not json',
        });

        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('InvalidRequest');
    });
});

// ---------------------------------------------------------------------------

describe('over the rate limit', () => {
    afterEach(() => {
        rateLimitVerdict = 'under';
    });

    it('refuses a procedure as RateLimitExceeded with a 429, and never reaches the service', async () => {
        rateLimitVerdict = 'over';
        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ text: 'hi' }),
        });

        expect(res.status).toBe(429);
        expect(await res.json()).toMatchObject({ error: 'RateLimitExceeded' });
        expect(audioPostService.createPost).not.toHaveBeenCalled();
    });
});

describe('dev.antiphony.audio.getPost', () => {
    it('returns the hydrated view for an anonymous (viewer-less) read', async () => {
        vi.mocked(audioPostService.getPostView).mockResolvedValueOnce(asView(VIEW));

        const res = await app().request('/xrpc/dev.antiphony.audio.getPost?id=p1', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(200);
        expect((await res.json()).uri).toBe(VIEW.uri);
        // Tenancy comes from the credential; the viewer is null with no actor.
        expect(audioPostService.getPostView).toHaveBeenCalledWith(TENANT_DID, 'p1', null);
    });

    it('passes the acting actor through as the viewer', async () => {
        vi.mocked(audioPostService.getPostView).mockResolvedValueOnce(asView(VIEW));

        await app().request('/xrpc/dev.antiphony.audio.getPost?id=p1', { headers: authHeaders() });

        expect(audioPostService.getPostView).toHaveBeenCalledWith(TENANT_DID, 'p1', 'u1');
    });

    it('404s as RecordNotFound when the post is absent or cross-tenant', async () => {
        vi.mocked(audioPostService.getPostView).mockResolvedValueOnce(asView(null));

        const res = await app().request('/xrpc/dev.antiphony.audio.getPost?id=nope', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe('RecordNotFound');
    });

    it('400s as InvalidRequest when `id` is missing, naming the parameter', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.getPost', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error).toBe('InvalidRequest');
        expect(body.message).toContain('id');
    });
});

// ---------------------------------------------------------------------------

describe('dev.antiphony.audio.getPosts', () => {
    const GET_POSTS = '/xrpc/dev.antiphony.audio.getPosts';
    const ids = (...list: string[]) => list.map((id) => `ids=${encodeURIComponent(id)}`).join('&');
    const POST_2 = { ...VIEW, uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/p2' };

    it('reads a repeated `ids` parameter and answers the bare `{ posts }` in service order', async () => {
        audioPostService.getPostViews.mockResolvedValueOnce([POST_2, VIEW]);

        const res = await app().request(`${GET_POSTS}?${ids('p2', 'p1')}`, { headers: authHeaders() });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).not.toHaveProperty('success');
        expect(body.posts.map((p: { uri: string }) => p.uri)).toEqual([POST_2.uri, VIEW.uri]);
        // Tenancy from the credential; the acting actor is the viewer.
        expect(audioPostService.getPostViews).toHaveBeenCalledWith(TENANT_DID, ['p2', 'p1'], 'u1');
    });

    it('takes a single `ids` on its own, and reads viewer-less without an acting actor', async () => {
        audioPostService.getPostViews.mockResolvedValueOnce([VIEW]);

        const res = await app().request(`${GET_POSTS}?ids=p1`, { headers: anonHeaders() });

        expect(res.status).toBe(200);
        expect(audioPostService.getPostViews).toHaveBeenCalledWith(TENANT_DID, ['p1'], null);
    });

    it('answers an empty list, not an error, when none of the posts is there', async () => {
        audioPostService.getPostViews.mockResolvedValueOnce([]);

        const res = await app().request(`${GET_POSTS}?${ids('gone')}`, { headers: authHeaders() });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ posts: [] });
    });

    it('fails the call, rather than leaving posts out, when the read fails', async () => {
        audioPostService.getPostViews.mockRejectedValueOnce(new Error('db down'));

        const res = await app().request(`${GET_POSTS}?${ids('p1')}`, { headers: authHeaders() });

        expect(res.status).toBeGreaterThanOrEqual(500);
        expect(await res.json()).not.toHaveProperty('posts');
    });

    it('400s as InvalidRequest with no ids, or more than 25', async () => {
        const none = await app().request(GET_POSTS, { headers: authHeaders() });
        expect(none.status).toBe(400);
        expect((await none.json()).error).toBe('InvalidRequest');

        const many = Array.from({ length: 26 }, (_, i) => `p${i}`);
        const over = await app().request(`${GET_POSTS}?${ids(...many)}`, { headers: authHeaders() });
        expect(over.status).toBe(400);
        expect((await over.json()).message).toContain('ids');
        expect(audioPostService.getPostViews).not.toHaveBeenCalled();
    });

    it('401s a caller with no service credential: there is no public projection', async () => {
        const res = await app().request(`${GET_POSTS}?${ids('p1')}`);

        expect(res.status).toBe(401);
        expect((await res.json()).error).toBe('AuthenticationRequired');
        expect(audioPostService.getPostViews).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------

describe('dev.antiphony.audio.getThread', () => {
    it('returns the parent plus its replies', async () => {
        vi.mocked(audioPostService.getPostView).mockResolvedValueOnce(asView(VIEW));
        vi.mocked(audioPostService.getReplies).mockResolvedValueOnce([asView(REPLY)!]);

        const res = await app().request('/xrpc/dev.antiphony.audio.getThread?id=p1', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.parent.uri).toBe(VIEW.uri);
        expect(body.replies).toHaveLength(1);
        // The thread query keys on the parent's uri, not its id.
        expect(audioPostService.getReplies).toHaveBeenCalledWith(TENANT_DID, VIEW.uri, null, {
            limit: 50,
            cursorId: undefined,
        });
    });

    it('omits cursor on a short page', async () => {
        vi.mocked(audioPostService.getPostView).mockResolvedValueOnce(asView(VIEW));
        vi.mocked(audioPostService.getReplies).mockResolvedValueOnce([asView(REPLY)!]);

        const res = await app().request('/xrpc/dev.antiphony.audio.getThread?id=p1&limit=50', {
            headers: anonHeaders(),
        });

        expect('cursor' in (await res.json())).toBe(false);
    });

    it('returns the last rkey as the cursor on a full page', async () => {
        vi.mocked(audioPostService.getPostView).mockResolvedValueOnce(asView(VIEW));
        vi.mocked(audioPostService.getReplies).mockResolvedValueOnce([asView(REPLY)!]);

        const res = await app().request('/xrpc/dev.antiphony.audio.getThread?id=p1&limit=1', {
            headers: anonHeaders(),
        });

        expect((await res.json()).cursor).toBe('r1');
    });

    it('404s when the parent is absent, rather than returning an empty thread', async () => {
        vi.mocked(audioPostService.getPostView).mockResolvedValueOnce(asView(null));

        const res = await app().request('/xrpc/dev.antiphony.audio.getThread?id=nope', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(404);
        expect(audioPostService.getReplies).not.toHaveBeenCalled();
    });

    it('400s on an out-of-range limit', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.getThread?id=p1&limit=500', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('InvalidRequest');
    });

    it('400s when neither or both of id and parentUri are provided', async () => {
        const neither = await app().request('/xrpc/dev.antiphony.audio.getThread', { headers: anonHeaders() });
        expect(neither.status).toBe(400);
        expect((await neither.json()).error).toBe('InvalidRequest');

        const both = await app().request(
            `/xrpc/dev.antiphony.audio.getThread?id=p1&parentUri=${encodeURIComponent(VIEW.uri)}`,
            { headers: anonHeaders() },
        );
        expect(both.status).toBe(400);
        expect((await both.json()).error).toBe('InvalidRequest');
    });

    it('401s when parentUri is requested without tenant authentication', async () => {
        const remoteUri = 'at://did:plc:creator0000000000000000/dev.antiphony.audio.post/3kremote1';
        const res = await app().request(
            `/xrpc/dev.antiphony.audio.getThread?parentUri=${encodeURIComponent(remoteUri)}`,
        );
        expect(res.status).toBe(401);
        expect((await res.json()).error).toBe('AuthenticationRequired');
    });

    it('returns remoteParent and hosted replies for a registered remote parentUri', async () => {
        const remoteUri = 'at://did:plc:creator0000000000000000/dev.antiphony.audio.post/3kremote1';
        const remoteRow = { uri: remoteUri, cid: 'bafyremote' };
        const remoteView = { uri: remoteUri, cid: 'bafyremote', kind: 'prompt' };
        audioPostService.getPostViewByUri.mockResolvedValueOnce(null);
        postDeletionService.getDeletedPost.mockResolvedValueOnce(null);
        remotePostService.get.mockResolvedValueOnce(remoteRow);
        remotePostService.hydrate.mockResolvedValueOnce([remoteView]);
        audioPostService.getReplies.mockResolvedValueOnce([asView(REPLY)!]);

        const res = await app().request(
            `/xrpc/dev.antiphony.audio.getThread?parentUri=${encodeURIComponent(remoteUri)}&limit=1`,
            { headers: anonHeaders() },
        );

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.remoteParent).toEqual(remoteView);
        expect(body.parent).toBeUndefined();
        expect(body.replies).toHaveLength(1);
        expect(body.cursor).toBe('r1');
        expect(audioPostService.getReplies).toHaveBeenCalledWith(TENANT_DID, remoteUri, null, {
            limit: 1,
            cursorId: undefined,
        });
    });

    it('returns parent and replies when parentUri resolves to a hosted post', async () => {
        audioPostService.getPostViewByUri.mockResolvedValueOnce(asView(VIEW));
        audioPostService.getReplies.mockResolvedValueOnce([asView(REPLY)!]);

        const res = await app().request(
            `/xrpc/dev.antiphony.audio.getThread?parentUri=${encodeURIComponent(VIEW.uri)}`,
            { headers: anonHeaders() },
        );

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.parent.uri).toBe(VIEW.uri);
        expect(body.remoteParent).toBeUndefined();
        expect(body.replies).toHaveLength(1);
        expect(remotePostService.get).not.toHaveBeenCalled();
    });

    it('does not let a deleted hosted post with a colliding rkey shadow a remote parentUri', async () => {
        const remoteUri = 'at://did:plc:creator0000000000000000/dev.antiphony.audio.post/same-rkey';
        const remoteView = { uri: remoteUri, cid: 'bafyremote', kind: 'prompt' };
        audioPostService.getPostViewByUri.mockResolvedValueOnce(null);
        postDeletionService.getDeletedPost.mockResolvedValueOnce({
            postId: 'same-rkey',
            uri: `at://${TENANT_DID}/dev.antiphony.audio.post/same-rkey`,
            deletedAt: new Date(),
        });
        remotePostService.get.mockResolvedValueOnce({ uri: remoteUri });
        remotePostService.hydrate.mockResolvedValueOnce([remoteView]);
        audioPostService.getReplies.mockResolvedValueOnce([]);

        const res = await app().request(
            `/xrpc/dev.antiphony.audio.getThread?parentUri=${encodeURIComponent(remoteUri)}`,
            { headers: anonHeaders() },
        );

        expect(res.status).toBe(200);
        expect((await res.json()).remoteParent).toEqual(remoteView);
    });

    it('410s with PostDeleted when hosted parentUri matches deleted_posts or remote post is deleted, and 404s when missing', async () => {
        // Exact hosted deleted URI match
        audioPostService.getPostViewByUri.mockResolvedValueOnce(null);
        postDeletionService.getDeletedPost.mockResolvedValueOnce({
            postId: 'gone-uri',
            uri: `at://${TENANT_DID}/dev.antiphony.audio.post/gone-uri`,
            deletedAt: new Date(),
        });
        const hostedDeleted = await app().request(
            `/xrpc/dev.antiphony.audio.getThread?parentUri=${encodeURIComponent(`at://${TENANT_DID}/dev.antiphony.audio.post/gone-uri`)}`,
            { headers: anonHeaders() },
        );
        expect(hostedDeleted.status).toBe(410);
        expect((await hostedDeleted.json()).error).toBe('PostDeleted');

        // Deleted remote post
        const remoteUri = 'at://did:plc:creator0000000000000000/dev.antiphony.audio.post/gone-remote';
        audioPostService.getPostViewByUri.mockResolvedValueOnce(null);
        postDeletionService.getDeletedPost.mockResolvedValueOnce(null);
        remotePostService.get.mockRejectedValueOnce(new ServiceError('removed', 410, undefined, REMOTE_POST_DELETED));
        const remoteDeleted = await app().request(
            `/xrpc/dev.antiphony.audio.getThread?parentUri=${encodeURIComponent(remoteUri)}`,
            { headers: anonHeaders() },
        );
        expect(remoteDeleted.status).toBe(410);
        expect((await remoteDeleted.json()).error).toBe('PostDeleted');

        // Missing remote post
        const missingUri = 'at://did:plc:creator0000000000000000/dev.antiphony.audio.post/missing';
        audioPostService.getPostViewByUri.mockResolvedValueOnce(null);
        postDeletionService.getDeletedPost.mockResolvedValueOnce(null);
        remotePostService.get.mockRejectedValueOnce(new ServiceError('missing', 404, undefined, REMOTE_POST_NOT_FOUND));
        const missing = await app().request(
            `/xrpc/dev.antiphony.audio.getThread?parentUri=${encodeURIComponent(missingUri)}`,
            { headers: anonHeaders() },
        );
        expect(missing.status).toBe(404);
        expect((await missing.json()).error).toBe('RecordNotFound');
    });
});

// ---------------------------------------------------------------------------

describe('dev.antiphony.audio.getPlaybackUrl', () => {
    it('resolves a cid to a playback url scoped to the caller tenancy', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.getPlaybackUrl?cid=bafyaudio', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(200);
        const { url } = await res.json();
        // The blob path is built from the credential's tenancy, never a param.
        expect(url).toContain(encodeURIComponent('blobs/did:web:test-app.example/bafyaudio'));
    });

    it('404s when the cid cannot form a safe object path', async () => {
        const res = await app().request(
            `/xrpc/dev.antiphony.audio.getPlaybackUrl?cid=${encodeURIComponent('../../etc/passwd')}`,
            { headers: anonHeaders() },
        );

        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe('RecordNotFound');
    });

    it('400s when `cid` is missing', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.getPlaybackUrl', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(400);
    });

    it('signs the url for audio stored in a space', async () => {
        const identity = await configureServiceIdentity();
        storage.stat.mockResolvedValueOnce({
            size: 100,
            mimeType: 'audio/mp4',
            metadata: { 'antiphony-space': 'game.bardcast.space.campaign/thornwood' },
        });
        try {
            const res = await app().request('/xrpc/dev.antiphony.audio.getPlaybackUrl?cid=bafyaudio', {
                headers: anonHeaders(),
            });

            expect(res.status).toBe(200);
            const { url } = await res.json();
            expect(url).toMatch(/&exp=\d+&sig=[A-Za-z0-9_-]{86}$/);
        } finally {
            identity.restore();
        }
    });

    it('refuses private audio rather than handing out an unsigned url, when it cannot sign', async () => {
        storage.stat.mockResolvedValueOnce({
            size: 100,
            mimeType: 'audio/mp4',
            metadata: { 'antiphony-space': 'game.bardcast.space.campaign/thornwood' },
        });

        const res = await app().request('/xrpc/dev.antiphony.audio.getPlaybackUrl?cid=bafyaudio', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe('RecordNotFound');
    });
});

// ---------------------------------------------------------------------------

describe('dev.antiphony.audio.getAudio', () => {
    const PATH = 'blobs/did:web:test-app.example/bafyaudio';
    const PRIVATE = { 'antiphony-space': 'game.bardcast.space.campaign/thornwood' };
    function stream(bytes: number[], over: Record<string, unknown> = {}) {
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
    const getAudio = (query: string, headers: Record<string, string> = {}) =>
        app().request(`/xrpc/dev.antiphony.audio.getAudio?${query}`, { headers: { ...anonHeaders(), ...headers } });

    afterEach(() => {
        renditionService = undefined;
    });

    it('requires service auth', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.getAudio?cid=bafyaudio');
        expect(res.status).toBe(401);
        expect(storage.openStream).not.toHaveBeenCalled();
    });

    it("streams the caller's own audio in a space, with no signature, and never lets it be cached", async () => {
        storage.openStream.mockResolvedValueOnce(stream([1, 2, 3], { metadata: PRIVATE }));

        const res = await getAudio('cid=bafyaudio');

        expect(res.status).toBe(200);
        expect(storage.openStream).toHaveBeenCalledWith(PATH, undefined);
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
        expect(res.headers.get('content-type')).toBe('audio/webm');
        expect(res.headers.get('cache-control')).toBe('private, no-store');
    });

    it('streams public audio the same way', async () => {
        storage.openStream.mockResolvedValueOnce(stream([4, 5]));

        const res = await getAudio('cid=bafyaudio');

        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
    });

    it('serves a single range', async () => {
        storage.openStream.mockResolvedValueOnce(stream([2, 3], { totalSize: 10 }));

        const res = await getAudio('cid=bafyaudio', { range: 'bytes=2-3' });

        expect(res.status).toBe(206);
        expect(storage.openStream).toHaveBeenCalledWith(PATH, { offset: 2, length: 2 });
        expect(res.headers.get('content-range')).toBe('bytes 2-3/10');
    });

    it('builds a rendition of private audio on a miss, without the public-audio check', async () => {
        const ensure = vi.fn(async () => true);
        renditionService = { ensure };
        storage.openStream
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(stream([9], { mimeType: 'application/octet-stream' }));

        const res = await getAudio('cid=bafyaudio&format=mp3');

        expect(res.status).toBe(200);
        expect(storage.stat).not.toHaveBeenCalled();
        expect(ensure).toHaveBeenCalledWith({ originAppId: 'did:web:test-app.example', cid: 'bafyaudio', format: 'mp3' });
        expect(storage.openStream).toHaveBeenLastCalledWith('renditions/did:web:test-app.example/bafyaudio.mp3', undefined);
        expect(res.headers.get('content-type')).toBe('audio/mpeg');
    });

    it('answers RecordNotFound for audio this tenancy does not have', async () => {
        storage.openStream.mockResolvedValueOnce(null);

        const res = await getAudio('cid=bafyaudio');

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'RecordNotFound', message: 'No audio for cid: bafyaudio' });
    });

    it('refuses an unsupported format and an unsafe cid before reading anything', async () => {
        const bad = await getAudio('cid=bafyaudio&format=wav');
        expect(bad.status).toBe(400);
        expect((await bad.json()).error).toBe('InvalidRequest');

        const unsafe = await getAudio(`cid=${encodeURIComponent('../other/bafy')}`);
        expect(unsafe.status).toBe(404);
        expect(storage.openStream).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------

describe('dev.antiphony.space.putSpace', () => {
    const putSpace = (body: Record<string, unknown> = { type: 'game.bardcast.space.campaign', skey: 'thornwood' }) =>
        app().request('/xrpc/dev.antiphony.space.putSpace', {
            method: 'POST',
            headers: { ...authHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });

    it('refuses with SpacesUnavailable, naming the missing setting, without a service identity', async () => {
        const res = await putSpace();

        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body.error).toBe('SpacesUnavailable');
        expect(body.message).toMatch(/ANTIPHONY_SERVICE_SIGNING_KEY is unset/);
        expect(spaceService.putSpace).not.toHaveBeenCalled();
    });

    it('stores the space once the deployment can sign playback URLs', async () => {
        const identity = await configureServiceIdentity();
        spaceService.putSpace.mockResolvedValueOnce({ type: 'game.bardcast.space.campaign', skey: 'thornwood' });
        try {
            const res = await putSpace();

            expect(res.status).toBe(200);
            expect(spaceService.putSpace).toHaveBeenCalledOnce();
        } finally {
            identity.restore();
        }
    });
});

// ---------------------------------------------------------------------------

describe('dev.antiphony.audio.createPost', () => {
    it('creates the post and answers with a StrongRef', async () => {
        vi.mocked(audioPostService.createPost).mockResolvedValueOnce({
            id: 'p1',
            cid: 'bafypost1',
        } as Awaited<ReturnType<typeof audioPostService.createPost>>);

        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ text: 'hello' }),
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/p1',
            cid: 'bafypost1',
        });
    });

    it('stamps tenancy and author server-side, ignoring any client-supplied values', async () => {
        vi.mocked(audioPostService.createPost).mockResolvedValueOnce({
            id: 'p1',
            cid: 'bafypost1',
        } as Awaited<ReturnType<typeof audioPostService.createPost>>);

        await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ text: 'hello', originAppId: 'other-tenant', authorId: 'someone-else' }),
        });

        expect(audioPostService.createPost).toHaveBeenCalledWith(
            expect.objectContaining({ originAppId: TENANT_DID, authorId: 'u1' }),
        );
    });

    it('400s as InvalidRequest on a payload that fails the schema', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ text: 42 }),
        });

        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('InvalidRequest');
        expect(audioPostService.createPost).not.toHaveBeenCalled();
    });

    const REF = { uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/root', cid: 'bafyroot' };

    it('passes a space named on a reply through to the service', async () => {
        vi.mocked(audioPostService.createPost).mockResolvedValueOnce({
            id: 'r1',
            cid: 'bafyreply1',
            space: { type: 'audio.voxpop.space.replies', skey: 'root', authorSegment: 'did:web:test-app.example' },
        } as Awaited<ReturnType<typeof audioPostService.createPost>>);

        const space = { type: 'audio.voxpop.space.replies', skey: 'root' };
        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ text: 'an answer', reply: { root: REF, parent: REF }, space }),
        });

        expect(res.status).toBe(200);
        expect(audioPostService.createPost).toHaveBeenCalledWith(expect.objectContaining({ space }));
        // The author segment is the authority's DID (atproto-authority-model.md D8).
        expect((await res.json()).uri).toBe(
            'at:space/did:web:test-app.example/audio.voxpop.space.replies/root/did:web:test-app.example/dev.antiphony.audio.post/r1',
        );
    });

    it('passes rootAuthorId through on a reply and 400s when supplied on a prompt', async () => {
        vi.mocked(audioPostService.createPost).mockResolvedValueOnce({
            id: 'r-remote',
            cid: 'bafyreplyremote',
        } as Awaited<ReturnType<typeof audioPostService.createPost>>);
        const remoteRef = { uri: 'at://did:plc:creator0000000000000000/dev.antiphony.audio.post/3kremote1', cid: 'bafyremote1' };

        const ok = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({
                text: 'replying to remote prompt',
                reply: { root: remoteRef, parent: remoteRef },
                rootAuthorId: 'creator-uid',
            }),
        });
        expect(ok.status).toBe(200);
        expect(audioPostService.createPost).toHaveBeenCalledWith(
            expect.objectContaining({ rootAuthorId: 'creator-uid', reply: { root: remoteRef, parent: remoteRef } }),
        );

        const bad = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ text: 'a prompt', rootAuthorId: 'creator-uid' }),
        });
        expect(bad.status).toBe(400);
        expect((await bad.json()).error).toBe('InvalidRequest');
    });

    it("passes spaceAuthor and the acting actor's DID through, and answers with the member's segment", async () => {
        const PLAYER = 'did:plc:abc123player';
        vi.mocked(audioPostService.createPost).mockResolvedValueOnce({
            id: 'r2',
            cid: 'bafyreply2',
            space: { type: 'game.bardcast.space.campaign', skey: 'thornwood', authorSegment: PLAYER },
        } as Awaited<ReturnType<typeof audioPostService.createPost>>);

        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json', 'x-antiphony-acting-actor-did': PLAYER }),
            body: JSON.stringify({ text: 'my answer', space: { type: 'game.bardcast.space.campaign', skey: 'thornwood' }, spaceAuthor: 'actor' }),
        });

        expect(res.status).toBe(200);
        expect(audioPostService.createPost).toHaveBeenCalledWith(expect.objectContaining({ spaceAuthor: 'actor', authorDid: PLAYER }));
        expect((await res.json()).uri).toBe(
            `at:space/did:web:test-app.example/game.bardcast.space.campaign/thornwood/${PLAYER}/dev.antiphony.audio.post/r2`,
        );
    });

    it("passes a named authority through, and answers with the post's own authority in its uri", async () => {
        const TABLE = 'did:plc:abcdefghijklmnopqrstuvwx';
        vi.mocked(audioPostService.createPost).mockResolvedValueOnce({
            id: 'p3',
            cid: 'bafyp3',
            originAppId: TENANT_DID,
            authority: TABLE,
        } as Awaited<ReturnType<typeof audioPostService.createPost>>);
        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ text: 'an org prompt', authority: TABLE }),
        });
        expect(res.status).toBe(200);
        expect(audioPostService.createPost).toHaveBeenCalledWith(expect.objectContaining({ authority: TABLE }));
        expect((await res.json()).uri).toBe(`at://${TABLE}/dev.antiphony.audio.post/p3`);
    });

    it('refuses an unknown spaceAuthor', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ text: 'hi', spaceAuthor: 'someone-else' }),
        });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('InvalidRequest');
    });

    it('answers a reply whose StrongRef CID is stale with the named error ReplyCidMismatch', async () => {
        const { ServiceError } = await import('shared/errors');
        vi.mocked(audioPostService.createPost).mockRejectedValueOnce(
            new ServiceError("reply.parent.cid doesn't match the parent post's CID", 400, undefined, 'REPLY_CID_MISMATCH'),
        );

        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ text: 'x', reply: { root: REF, parent: { ...REF, cid: 'bafyplaceholder' } } }),
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
            error: 'ReplyCidMismatch',
            message: "reply.parent.cid doesn't match the parent post's CID",
        });
    });
});

// ---------------------------------------------------------------------------

describe('dev.antiphony.audio.createPost — Idempotency-Key', () => {
    const KEY = { 'idempotency-key': 'retry-me' };

    function create(body: unknown = { text: 'hello' }, headers: Record<string, string> = KEY) {
        return app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json', ...headers }),
            body: JSON.stringify(body),
        });
    }

    function created(id: string, cid: string) {
        vi.mocked(audioPostService.createPost).mockResolvedValueOnce({ id, cid } as Awaited<
            ReturnType<typeof audioPostService.createPost>
        >);
    }

    it('replays the first response for a retry and creates one post', async () => {
        created('p1', 'bafypost1');

        const first = await create();
        const second = await create();

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(await second.json()).toEqual(await first.clone().json());
        expect(await first.json()).toEqual({
            uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/p1',
            cid: 'bafypost1',
        });
        expect(audioPostService.createPost).toHaveBeenCalledTimes(1);
    });

    it('answers a duplicate that arrives while the first is in flight with 409 Conflict', async () => {
        let finish!: () => void;
        vi.mocked(audioPostService.createPost).mockImplementationOnce(
            () => new Promise((resolve) => { finish = () => resolve({ id: 'p1', cid: 'bafypost1' }); }),
        );

        const inFlight = create();
        await vi.waitFor(() => expect(audioPostService.createPost).toHaveBeenCalled());
        const duplicate = await create();

        expect(duplicate.status).toBe(409);
        expect(await duplicate.json()).toEqual({
            error: 'Conflict',
            message: 'An earlier request with the same idempotency key is still in flight',
        });
        finish();
        expect((await inFlight).status).toBe(200);
        expect(audioPostService.createPost).toHaveBeenCalledTimes(1);
    });

    it('releases the claim after a validation failure, so a corrected retry creates the post', async () => {
        const bad = await create({ text: 'hi', spaceAuthor: 'someone-else' });
        expect(bad.status).toBe(400);
        expect(idempotencyStore.release).toHaveBeenCalledTimes(1);
        expect(idempotencyStore.settle).not.toHaveBeenCalled();

        created('p1', 'bafypost1');
        const retry = await create({ text: 'hi' });
        expect(retry.status).toBe(200);
        expect(audioPostService.createPost).toHaveBeenCalledTimes(1);
    });

    it('releases the claim after a malformed body', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json', ...KEY }),
            body: '{not json',
        });
        expect(res.status).toBe(400);
        expect(idempotencyStore.release).toHaveBeenCalledTimes(1);
        expect(idempotencyRecords.size).toBe(0);
    });

    it('releases the claim after a thrown service error, so a retry is not locked out', async () => {
        const { ServiceError } = await import('shared/errors');
        vi.mocked(audioPostService.createPost).mockRejectedValueOnce(new ServiceError('nope', 400));

        const failed = await create();
        expect(failed.status).toBe(400);
        expect(idempotencyStore.release).toHaveBeenCalledTimes(1);
        expect(idempotencyStore.settle).not.toHaveBeenCalled();

        created('p1', 'bafypost1');
        expect((await create()).status).toBe(200);
    });

    it('does not release the claim after a successful create', async () => {
        created('p1', 'bafypost1');
        await create();
        expect(idempotencyStore.release).not.toHaveBeenCalled();
        expect(idempotencyStore.settle).toHaveBeenCalledTimes(1);
    });

    it('behaves as before without the header: no store use, a second post per request', async () => {
        created('p1', 'bafypost1');
        created('p2', 'bafypost2');

        await create({ text: 'hello' }, {});
        const second = await create({ text: 'hello' }, {});

        expect((await second.json()).cid).toBe('bafypost2');
        expect(audioPostService.createPost).toHaveBeenCalledTimes(2);
        expect(idempotencyStore.claim).not.toHaveBeenCalled();
        expect(idempotencyStore.settle).not.toHaveBeenCalled();
    });

    it('keeps one actor\'s key from another actor\'s retry', async () => {
        created('p1', 'bafypost1');
        created('p2', 'bafypost2');

        await create();
        const other = await app().request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json', 'x-antiphony-acting-actor': 'u2', ...KEY }),
            body: JSON.stringify({ text: 'hello' }),
        });

        expect((await other.json()).cid).toBe('bafypost2');
        expect(audioPostService.createPost).toHaveBeenCalledTimes(2);
    });
});

describe('dev.antiphony.audio.createPost — declared errors', () => {
    /**
     * Every refusal the domain can give a create, rendered by this adapter,
     * must be an error the lexicon declares (or one every XRPC method may
     * answer). A client generated from the lexicon has no case for anything
     * else. A reply by a non-participant answered `Forbidden` for a while with
     * no such error declared.
     */
    const ANY_METHOD = new Set(['AuthenticationRequired', 'RateLimitExceeded', 'InternalServerError']);

    it('answers only errors the lexicon declares', async () => {
        const { readFileSync } = await import('node:fs');
        const { ForbiddenError, NotFoundError, ValidationError, ServiceError } = await import('shared/errors');
        const { REPLY_CID_MISMATCH } = await import('@antiphony/core/appview/services/audio-posts');
        const lexicon = JSON.parse(
            readFileSync(new URL('../../../../../../lexicons/dev/antiphony/audio/createPost.json', import.meta.url), 'utf8'),
        ) as { defs: { main: { errors: { name: string }[] } } };
        const declared = new Set(lexicon.defs.main.errors.map((e) => e.name));

        const refusals = [
            new ValidationError("reply.root must name the thread's root post"),
            new NotFoundError('Parent post not found'),
            new ForbiddenError('Only the thread participants can reply here'),
            new ServiceError("reply.parent.cid doesn't match", 400, undefined, REPLY_CID_MISMATCH),
            new ServiceError('Idempotency conflict', 409),
        ];
        const undeclared: string[] = [];
        for (const err of refusals) {
            vi.mocked(audioPostService.createPost).mockRejectedValueOnce(err);
            const res = await app().request('/xrpc/dev.antiphony.audio.createPost', {
                method: 'POST',
                headers: authHeaders({ 'content-type': 'application/json' }),
                body: JSON.stringify({ text: 'x' }),
            });
            const { error } = (await res.json()) as { error: string };
            if (!declared.has(error) && !ANY_METHOD.has(error)) undeclared.push(`${err.status} → ${error}`);
        }
        expect(undeclared).toEqual([]);
    });
});

describe('dev.antiphony.audio.reprocessPost', () => {
    it('sets processing and returns the re-hydrated view', async () => {
        vi.mocked(audioPostService.setProcessing).mockResolvedValueOnce(
            {} as Awaited<ReturnType<typeof audioPostService.setProcessing>>,
        );
        vi.mocked(audioPostService.getPostView).mockResolvedValueOnce(asView(VIEW));

        const res = await app().request('/xrpc/dev.antiphony.audio.reprocessPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ id: 'p1', processing: { transcribe: true } }),
        });

        expect(res.status).toBe(200);
        expect((await res.json()).uri).toBe(VIEW.uri);
        expect(audioPostService.setProcessing).toHaveBeenCalledWith(
            TENANT_DID,
            'p1',
            'u1',
            expect.anything(),
        );
    });

    it('400s when the request enables no processing stage', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.reprocessPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ id: 'p1', processing: {} }),
        });

        expect(res.status).toBe(400);
        expect((await res.json()).message).toContain('at least one processing stage');
        expect(audioPostService.setProcessing).not.toHaveBeenCalled();
    });

    it('400s when `id` is absent from the body', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.reprocessPost', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ processing: { transcribe: true } }),
        });

        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('InvalidRequest');
    });
});

// ---------------------------------------------------------------------------

describe('GET /xrpc/dev.antiphony.audio.getPost — deleted ledger', () => {
    it('410s with PostDeleted when the post is in this tenant deletion ledger', async () => {
        audioPostService.getPostView.mockResolvedValueOnce(null);
        postDeletionService.getDeletedPost.mockResolvedValueOnce({
            postId: 'gone-1',
            uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/gone-1',
            deletedAt: new Date(),
        });

        const res = await app().request('/xrpc/dev.antiphony.audio.getPost?id=gone-1', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(410);
        expect(await res.json()).toEqual({
            error: 'PostDeleted',
            message: 'Post deleted: gone-1',
        });
    });

    it('410s with PostDeleted on getThread when the parent post was deleted', async () => {
        audioPostService.getPostView.mockResolvedValueOnce(null);
        postDeletionService.getDeletedPost.mockResolvedValueOnce({
            postId: 'gone-2',
            uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/gone-2',
            deletedAt: new Date(),
        });

        const res = await app().request('/xrpc/dev.antiphony.audio.getThread?id=gone-2', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(410);
        expect(await res.json()).toEqual({
            error: 'PostDeleted',
            message: 'Post deleted: gone-2',
        });
    });
});

// ---------------------------------------------------------------------------

describe('GET /xrpc/dev.antiphony.audio.listPosts', () => {
    it('401s without an acting actor', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.listPosts', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(401);
        expect((await res.json()).error).toBe('AuthenticationRequired');
    });

    it('lists the acting actor posts and emits cursor only on a full page', async () => {
        const postA = { ...VIEW, uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/p1' };
        const postB = { ...VIEW, uri: 'at://did:web:test-app.example/dev.antiphony.audio.post/p2' };
        audioPostService.getPostsForAuthor.mockResolvedValueOnce([postA, postB]);

        const fullRes = await app().request('/xrpc/dev.antiphony.audio.listPosts?limit=2&kind=prompt', {
            headers: authHeaders(),
        });

        expect(fullRes.status).toBe(200);
        const fullBody = await fullRes.json();
        expect(fullBody.posts).toHaveLength(2);
        expect(fullBody.cursor).toBe('p2');
        expect(audioPostService.getPostsForAuthor).toHaveBeenCalledWith(TENANT_DID, 'u1', 'u1', {
            limit: 2,
            cursorId: undefined,
            kind: 'prompt',
        });

        audioPostService.getPostsForAuthor.mockResolvedValueOnce([postA]);
        const lastRes = await app().request('/xrpc/dev.antiphony.audio.listPosts?limit=2&cursor=p2', {
            headers: authHeaders(),
        });
        expect(lastRes.status).toBe(200);
        const lastBody = await lastRes.json();
        expect(lastBody.posts).toHaveLength(1);
        expect('cursor' in lastBody).toBe(false);
    });

    it('switches to getRepliesByRootAuthor when rootAuthor is set', async () => {
        audioPostService.getRepliesByRootAuthor.mockResolvedValueOnce([]);

        const res = await app().request('/xrpc/dev.antiphony.audio.listPosts?rootAuthor=creator-1&limit=10', {
            headers: authHeaders(),
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ posts: [] });
        expect(audioPostService.getRepliesByRootAuthor).toHaveBeenCalledWith(TENANT_DID, 'creator-1', 'u1', {
            limit: 10,
            cursorId: undefined,
        });
    });

    it('forwards excludeSpaceType on both slices and rejects invalid NSIDs', async () => {
        audioPostService.getPostsForAuthor.mockResolvedValueOnce([]);
        const authorRes = await app().request(
            '/xrpc/dev.antiphony.audio.listPosts?limit=5&kind=prompt&excludeSpaceType=audio.voxpop.space.private',
            { headers: authHeaders() },
        );
        expect(authorRes.status).toBe(200);
        expect(audioPostService.getPostsForAuthor).toHaveBeenCalledWith(TENANT_DID, 'u1', 'u1', {
            limit: 5,
            cursorId: undefined,
            kind: 'prompt',
            excludeSpaceType: 'audio.voxpop.space.private',
        });

        audioPostService.getRepliesByRootAuthor.mockResolvedValueOnce([]);
        const rootRes = await app().request(
            '/xrpc/dev.antiphony.audio.listPosts?rootAuthor=creator-1&limit=5&excludeSpaceType=audio.voxpop.space.private',
            { headers: authHeaders() },
        );
        expect(rootRes.status).toBe(200);
        expect(audioPostService.getRepliesByRootAuthor).toHaveBeenCalledWith(TENANT_DID, 'creator-1', 'u1', {
            limit: 5,
            cursorId: undefined,
            excludeSpaceType: 'audio.voxpop.space.private',
        });

        const badRes = await app().request('/xrpc/dev.antiphony.audio.listPosts?excludeSpaceType=not-an-nsid', {
            headers: authHeaders(),
        });
        expect(badRes.status).toBe(400);
        expect((await badRes.json()).error).toBe('InvalidRequest');
    });
});

// ---------------------------------------------------------------------------

describe('POST /xrpc/dev.antiphony.audio.deletePost', () => {
    it('deletes a post at the tenant level (no acting actor required) and 404s when missing', async () => {
        const result = {
            status: 'deleted' as const,
            complete: true,
            deleted: [{ postId: 'p1', uri: VIEW.uri, kind: 'prompt' as const }],
            kept: [],
        };
        postDeletionService.deletePost.mockResolvedValueOnce(result);

        const res = await app().request('/xrpc/dev.antiphony.audio.deletePost', {
            method: 'POST',
            headers: { ...anonHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify({ id: 'p1', replies: 'keep-with-did' }),
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(result);
        expect(postDeletionService.deletePost).toHaveBeenCalledWith(TENANT_DID, 'p1', 'keep-with-did');

        postDeletionService.deletePost.mockResolvedValueOnce(null);
        const missing = await app().request('/xrpc/dev.antiphony.audio.deletePost', {
            method: 'POST',
            headers: { ...anonHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify({ id: 'nope' }),
        });
        expect(missing.status).toBe(404);
        expect((await missing.json()).error).toBe('RecordNotFound');
    });
});

// ---------------------------------------------------------------------------

describe('POST /xrpc/dev.antiphony.audio.eraseAuthor', () => {
    it('erases an author with defaults and forwards explicit replies and limit', async () => {
        const result = {
            complete: true,
            deleted: [{ postId: 'p1', uri: VIEW.uri, kind: 'prompt' as const }],
            kept: [],
        };
        postDeletionService.eraseAuthor.mockResolvedValueOnce(result);

        const res = await app().request('/xrpc/dev.antiphony.audio.eraseAuthor', {
            method: 'POST',
            headers: { ...anonHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify({ authorId: 'user-9', replies: 'keep', limit: 25 }),
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(result);
        expect(postDeletionService.eraseAuthor).toHaveBeenCalledWith(TENANT_DID, 'user-9', 'keep', 25);
    });

    it('400s when authorId is missing', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.eraseAuthor', {
            method: 'POST',
            headers: { ...anonHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify({}),
        });

        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('InvalidRequest');
    });
});

// ---------------------------------------------------------------------------

describe('GET /xrpc/dev.antiphony.server.describeServer', () => {
    it('answers publicly without a service token', async () => {
        const res = await app().request('/xrpc/dev.antiphony.server.describeServer');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({
            service: 'antiphony-core-api',
            status: 'ok',
        });
        expect(typeof body.version).toBe('string');
        // Per stage, the classes the deployment serves (specs/processing-classes.md § 4).
        expect(typeof body.processing).toBe('object');
    });
});

// ---------------------------------------------------------------------------

describe('POST /xrpc/dev.antiphony.audio.uploadAudio', () => {
    it('401s without an acting actor', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.uploadAudio', {
            method: 'POST',
            headers: { ...anonHeaders(), 'content-type': 'audio/webm' },
            body: Buffer.from([1, 2, 3]),
        });

        expect(res.status).toBe(401);
        expect((await res.json()).error).toBe('AuthenticationRequired');
    });

    it('400s an empty body or unsupported audio Content-Type', async () => {
        const empty = await app().request('/xrpc/dev.antiphony.audio.uploadAudio', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'audio/webm' }),
            body: Buffer.alloc(0),
        });
        expect(empty.status).toBe(400);
        expect((await empty.json()).error).toBe('InvalidRequest');

        const badType = await app().request('/xrpc/dev.antiphony.audio.uploadAudio', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'image/png' }),
            body: Buffer.from([1, 2, 3]),
        });
        expect(badType.status).toBe(400);
        expect((await badType.json()).error).toBe('InvalidRequest');
    });

    it('stores raw audio bytes (normalising codecs parameter) and returns the blob ref', async () => {
        storage.stat.mockResolvedValueOnce(null);
        storage.uploadFile.mockResolvedValueOnce('r2://bucket/blobs/did:web:test-app.example/cid');

        const res = await app().request('/xrpc/dev.antiphony.audio.uploadAudio', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'audio/webm; codecs=opus' }),
            body: Buffer.from([10, 20, 30, 40]),
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.blob).toMatchObject({
            $type: 'blob',
            mimeType: 'audio/webm',
            size: 4,
        });
        expect(body.blob.ref.$link).toMatch(/^bafk/);
        expect(body.space).toBeUndefined();
        expect(storage.uploadFile).toHaveBeenCalledTimes(1);
    });

    it('stores private audio in a hosted space named by query params and replays on Idempotency-Key', async () => {
        spaceService.getSpace.mockResolvedValueOnce({ type: 'game.bardcast.space.campaign', skey: 'c1' });
        storage.stat.mockResolvedValueOnce(null);
        storage.uploadFile.mockResolvedValueOnce('r2://bucket/blobs/did:web:test-app.example/cid');

        const url = '/xrpc/dev.antiphony.audio.uploadAudio?spaceType=game.bardcast.space.campaign&skey=c1';
        const headers = authHeaders({
            'content-type': 'audio/mpeg',
            'Idempotency-Key': 'upload-key-1',
        });

        const first = await app().request(url, { method: 'POST', headers, body: Buffer.from([5, 6, 7]) });
        expect(first.status).toBe(200);
        const firstBody = await first.json();
        expect(firstBody.space).toEqual({ type: 'game.bardcast.space.campaign', skey: 'c1' });

        // Second call with same Idempotency-Key replays without touching storage again.
        const second = await app().request(url, { method: 'POST', headers, body: Buffer.from([5, 6, 7]) });
        expect(second.status).toBe(200);
        expect(await second.json()).toEqual(firstBody);
        expect(storage.uploadFile).toHaveBeenCalledTimes(1);
    });

    it('409s with Conflict when the same Idempotency-Key is still in flight', async () => {
        idempotencyStore.claim.mockResolvedValueOnce('in-progress');

        const res = await app().request('/xrpc/dev.antiphony.audio.uploadAudio', {
            method: 'POST',
            headers: authHeaders({
                'content-type': 'audio/webm',
                'Idempotency-Key': 'in-flight-upload',
            }),
            body: Buffer.from([1, 2, 3]),
        });

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('Conflict');
        expect(storage.uploadFile).not.toHaveBeenCalled();
    });

    it('404s when the named hosted space does not exist', async () => {
        const { NotFoundError } = await import('shared/errors');
        spaceService.getSpace.mockRejectedValueOnce(new NotFoundError('Space not found'));

        const res = await app().request(
            '/xrpc/dev.antiphony.audio.uploadAudio?spaceType=game.bardcast.space.campaign&skey=missing',
            {
                method: 'POST',
                headers: authHeaders({ 'content-type': 'audio/webm' }),
                body: Buffer.from([1, 2, 3]),
            },
        );

        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe('RecordNotFound');
    });

    it('accepts remoteSpace for a space hosted elsewhere and rejects combining remoteSpace with spaceType', async () => {
        const { NotFoundError } = await import('shared/errors');
        didRegistryService.get.mockRejectedValueOnce(new NotFoundError('Not registered'));
        storage.stat.mockResolvedValueOnce(null);
        storage.uploadFile.mockResolvedValueOnce('r2://bucket/blobs/did:web:test-app.example/cid');

        const remoteSpace = 'at:space/did:plc:group0000000000000000000/game.bardcast.space.campaign/c1';
        const ok = await app().request(
            `/xrpc/dev.antiphony.audio.uploadAudio?remoteSpace=${encodeURIComponent(remoteSpace)}`,
            {
                method: 'POST',
                headers: authHeaders({ 'content-type': 'audio/webm' }),
                body: Buffer.from([8, 9, 10]),
            },
        );
        expect(ok.status).toBe(200);
        expect((await ok.json()).space).toEqual({
            type: 'game.bardcast.space.campaign',
            skey: 'c1',
            authority: 'did:plc:group0000000000000000000',
        });

        const both = await app().request(
            `/xrpc/dev.antiphony.audio.uploadAudio?remoteSpace=${encodeURIComponent(remoteSpace)}&spaceType=game.bardcast.space.campaign&skey=c1`,
            {
                method: 'POST',
                headers: authHeaders({ 'content-type': 'audio/webm' }),
                body: Buffer.from([8, 9, 10]),
            },
        );
        expect(both.status).toBe(400);
        expect((await both.json()).error).toBe('InvalidRequest');
    });
});

// ---------------------------------------------------------------------------

describe('surface wiring', () => {
    it('404s an unknown method NSID', async () => {
        const res = await app().request('/xrpc/dev.antiphony.audio.notAMethod', {
            headers: anonHeaders(),
        });

        expect(res.status).toBe(404);
    });
});

// ---------------------------------------------------------------------------

describe('public and ATProto inter-service reads (D-2, D-13)', () => {
    it('serves a flat post anonymously on getPost and 404s when absent or in a space', async () => {
        const flatRecord = { id: 'p1', originAppId: TENANT_DID, kind: 'prompt' as const };
        audioPostService.getPublicPostRecord.mockResolvedValueOnce(flatRecord);
        audioPostService.hydratePublicPost.mockResolvedValueOnce(VIEW);

        const ok = await app().request('/xrpc/dev.antiphony.audio.getPost?id=p1');
        expect(ok.status).toBe(200);
        expect((await ok.json()).uri).toBe(VIEW.uri);
        expect(audioPostService.getPostView).not.toHaveBeenCalled();

        audioPostService.getPublicPostRecord.mockResolvedValueOnce(null);
        const missing = await app().request('/xrpc/dev.antiphony.audio.getPost?id=space-post');
        expect(missing.status).toBe(404);
        expect((await missing.json()).error).toBe('RecordNotFound');
        expect(postDeletionService.getDeletedPost).not.toHaveBeenCalled();
    });

    it('serves a flat thread anonymously on getThread using only flat replies', async () => {
        const flatRecord = { id: 'p1', originAppId: TENANT_DID, kind: 'prompt' as const };
        audioPostService.getPublicPostRecord.mockResolvedValueOnce(flatRecord);
        audioPostService.hydratePublicPost.mockResolvedValueOnce(VIEW);
        audioPostService.getPublicReplies.mockResolvedValueOnce([REPLY]);

        const res = await app().request('/xrpc/dev.antiphony.audio.getThread?id=p1&limit=10');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.parent.uri).toBe(VIEW.uri);
        expect(body.replies).toHaveLength(1);
        expect(audioPostService.getPublicReplies).toHaveBeenCalledWith(TENANT_DID, VIEW.uri, {
            limit: 10,
            cursorId: undefined,
        });
    });

    it('accepts a valid ATProto inter-service JWT and keys rate limiting on its iss DID (D-13)', async () => {
        verifyAtprotoServiceAuthMock.mockResolvedValueOnce({
            ok: true,
            iss: 'did:plc:externalappview000000000',
            claims: {
                iss: 'did:plc:externalappview000000000',
                aud: 'did:web:api.antiphony.test',
                lxm: 'dev.antiphony.audio.getPost',
                exp: Math.floor(Date.now() / 1000) + 60,
            },
        });
        audioPostService.getPublicPostRecord.mockResolvedValueOnce({ id: 'p1', originAppId: TENANT_DID });
        audioPostService.hydratePublicPost.mockResolvedValueOnce(VIEW);

        const res = await app().request('/xrpc/dev.antiphony.audio.getPost?id=p1', {
            headers: { Authorization: 'Bearer header.payload.signature' },
        });

        expect(res.status).toBe(200);
        expect(rateLimitKeys.some((k) => k.endsWith('atproto-service:did:plc:externalappview000000000'))).toBe(true);
    });

    it('401s an invalid Bearer token rather than silently downgrading to anonymous', async () => {
        verifyAtprotoServiceAuthMock.mockResolvedValueOnce({ ok: false, reason: 'bad-signature' });

        const res = await app().request('/xrpc/dev.antiphony.audio.getPost?id=p1', {
            headers: { Authorization: 'Bearer not-a-valid-token' },
        });

        expect(res.status).toBe(401);
        expect((await res.json()).error).toBe('AuthenticationRequired');
        expect(audioPostService.getPublicPostRecord).not.toHaveBeenCalled();
    });
});
