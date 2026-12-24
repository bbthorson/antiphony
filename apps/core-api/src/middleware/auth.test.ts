import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

/**
 * Tests for the ATProto-native auth middleware (`requireAllowedDid`,
 * `requireServiceToken`, `requireAuth`).
 */

process.env.LOG_LEVEL = 'silent';
process.env.ANTIPHONY_PUBLIC_BASE_URL = 'https://api.antiphony.dev';

const registeredDids = new Set<string>();
vi.mock('../composition.js', () => ({
    servicesFor: () => ({
        tenantService: {
            find: async (did: string) =>
                registeredDids.has(did)
                    ? { did, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' }
                    : null,
        },
    }),
}));

const {
    requireAllowedDid,
    requireServiceToken,
    requireAuth,
    ACTING_ACTOR_HEADER,
    ACTING_ACTOR_DID_HEADER,
} = await import('./auth.js');
const { requestId } = await import('./request-id.js');
const { errorHandler } = await import('./error-handler.js');
const { seedTestTenant, testAuthHeader, resetTestTenants } = await import('../lib/testing/test-auth.js');

const TEST_DID = 'did:web:test-app.example';

function makeApp(middleware: 'allowed' | 'service' | 'required') {
    const app = new Hono();
    app.onError(errorHandler);
    app.use('*', requestId());
    const mw =
        middleware === 'allowed'
            ? requireAllowedDid()
            : middleware === 'service'
              ? requireServiceToken()
              : requireAuth();
    app.get('/xrpc/dev.antiphony.test.probe', mw, (c) => {
        return c.json({
            viewerUid: c.get('viewerUid'),
            originAppId: c.get('originAppId'),
            actingActorDid: c.get('actingActorDid'),
        });
    });
    return app;
}

async function svc(actor?: string, did?: string): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
        authorization: await testAuthHeader(TEST_DID, 'GET', '/xrpc/dev.antiphony.test.probe'),
    };
    if (actor !== undefined) headers[ACTING_ACTOR_HEADER] = actor;
    if (did !== undefined) headers[ACTING_ACTOR_DID_HEADER] = did;
    return headers;
}

beforeEach(async () => {
    resetTestTenants();
    registeredDids.clear();
    registeredDids.add(TEST_DID);
    await seedTestTenant(TEST_DID, { registered: false });
});

describe('requireServiceToken', () => {
    it('returns 401 when the Authorization header is missing', async () => {
        const res = await makeApp('service').request('/xrpc/dev.antiphony.test.probe');
        expect(res.status).toBe(401);
        expect((await res.json()).error.message).toBe('Authentication required');
    });

    it('returns 401 on a malformed Authorization header (no Bearer prefix)', async () => {
        const res = await makeApp('service').request('/xrpc/dev.antiphony.test.probe', {
            headers: { authorization: 'some-raw-token' },
        });
        expect(res.status).toBe(401);
    });

    it('returns 401 on an invalid JWT', async () => {
        const res = await makeApp('service').request('/xrpc/dev.antiphony.test.probe', {
            headers: { authorization: 'Bearer not-a-jwt' },
        });
        expect(res.status).toBe(401);
        expect((await res.json()).error.message).toBe('Invalid authentication token');
    });

    it('returns 403 when the DID is not in ANTIPHONY_ALLOWED_APP_DIDS', async () => {
        process.env.ANTIPHONY_ALLOWED_APP_DIDS = 'did:web:other.example';
        const res = await makeApp('service').request('/xrpc/dev.antiphony.test.probe', {
            headers: await svc(),
        });
        expect(res.status).toBe(403);
    });

    it('refuses an unlisted issuer without fetching its DID document', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
        try {
            // Signed by a key nothing has cached: resolving it would mean a fetch.
            const headers = {
                authorization: await testAuthHeader('did:web:attacker.example', 'GET', '/xrpc/dev.antiphony.test.probe'),
            };
            for (const kind of ['allowed', 'service', 'required'] as const) {
                const res = await makeApp(kind).request('/xrpc/dev.antiphony.test.probe', { headers });
                expect(res.status).toBe(403);
            }
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('returns 403 when the DID is allowlisted but not yet registered', async () => {
        registeredDids.clear();
        const res = await makeApp('service').request('/xrpc/dev.antiphony.test.probe', {
            headers: await svc(),
        });
        expect(res.status).toBe(403);
    });

    it('decorates the context on a valid ATProto JWT + acting-actor', async () => {
        const res = await makeApp('service').request('/xrpc/dev.antiphony.test.probe', {
            headers: await svc('actor-1', 'did:web:voxpop.audio'),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            viewerUid: 'actor-1',
            originAppId: TEST_DID,
            actingActorDid: 'did:web:voxpop.audio',
        });
    });

    it('allows an anonymous read: valid JWT, no acting-actor (viewerUid null, tenancy set)', async () => {
        const res = await makeApp('service').request('/xrpc/dev.antiphony.test.probe', {
            headers: await svc(),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            viewerUid: null,
            originAppId: TEST_DID,
            actingActorDid: null,
        });
    });
});

describe('requireAllowedDid', () => {
    it('allows an allowlisted DID even before it is registered in tenants', async () => {
        registeredDids.clear();
        const res = await makeApp('allowed').request('/xrpc/dev.antiphony.test.probe', {
            headers: await svc(),
        });
        expect(res.status).toBe(200);
        expect((await res.json()).originAppId).toBe(TEST_DID);
    });
});

describe('requireAuth', () => {
    it('returns 401 when X-Antiphony-Acting-Actor is missing', async () => {
        const res = await makeApp('required').request('/xrpc/dev.antiphony.test.probe', {
            headers: await svc(),
        });
        expect(res.status).toBe(401);
        expect((await res.json()).error.message).toMatch(/X-Antiphony-Acting-Actor/);
    });

    it('passes when both JWT and acting-actor are present', async () => {
        const res = await makeApp('required').request('/xrpc/dev.antiphony.test.probe', {
            headers: await svc('actor-1'),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            viewerUid: 'actor-1',
            originAppId: TEST_DID,
            actingActorDid: null,
        });
    });
});
