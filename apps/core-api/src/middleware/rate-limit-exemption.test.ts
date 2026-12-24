import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const hit = vi.fn(async () => 'under' as const);

vi.mock('../composition.js', () => ({
    servicesFor: () => ({ rateLimitStore: { hit } }),
}));

vi.mock('../lib/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const TENANT_DID = 'did:web:did.voxpop.audio';

beforeEach(async () => {
    vi.clearAllMocks();
    const { resetTestTenants, seedTestTenant } = await import('../lib/testing/test-auth.js');
    resetTestTenants();
    await seedTestTenant(TENANT_DID);
    const { resetRateLimitCircuitForTest } = await import('./rate-limit.js');
    resetRateLimitCircuitForTest();
});

async function appWith(exempt: boolean) {
    const { rateLimit, RATE_LIMITS } = await import('./rate-limit.js');
    const a = new Hono();
    a.get(
        '/audio',
        rateLimit(RATE_LIMITS.read, exempt ? { exemptServiceCallers: true } : {}),
        (c) => c.json({ ok: true }),
    );
    return a;
}

describe('rateLimit — exemptServiceCallers', () => {
    it('does not consult the limiter for a valid allowlisted ATProto JWT', async () => {
        const { testAuthHeader } = await import('../lib/testing/test-auth.js');
        const a = await appWith(true);
        const res = await a.request('/audio', {
            headers: { authorization: await testAuthHeader(TENANT_DID, 'GET', '/audio') },
        });

        expect(res.status).toBe(200);
        expect(hit).not.toHaveBeenCalled();
    });

    it('still limits an anonymous caller on the same route', async () => {
        const a = await appWith(true);
        const res = await a.request('/audio');

        expect(res.status).toBe(200);
        expect(hit).toHaveBeenCalledTimes(1);
    });

    it('still limits a caller presenting an UNRECOGNISED token', async () => {
        const a = await appWith(true);
        const res = await a.request('/audio', {
            headers: { authorization: `Bearer ${'b'.repeat(40)}` },
        });

        expect(res.status).toBe(200);
        expect(hit).toHaveBeenCalledTimes(1);
    });

    it('limits an unlisted issuer without fetching its DID document', async () => {
        const { testAuthHeader } = await import('../lib/testing/test-auth.js');
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
        try {
            const a = await appWith(true);
            await a.request('/audio', {
                headers: { authorization: await testAuthHeader('did:web:attacker.example', 'GET', '/audio') },
            });
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(hit).toHaveBeenCalledTimes(1);
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('still limits when the header is malformed rather than absent', async () => {
        const { signTestJwt } = await import('../lib/testing/test-auth.js');
        const a = await appWith(true);
        await a.request('/audio', { headers: { authorization: await signTestJwt(TENANT_DID, 'GET', '/audio') } });

        expect(hit).toHaveBeenCalledTimes(1);
    });

    it('limits a valid JWT when the route did NOT opt in', async () => {
        const { testAuthHeader } = await import('../lib/testing/test-auth.js');
        const a = await appWith(false);
        await a.request('/audio', {
            headers: { authorization: await testAuthHeader(TENANT_DID, 'GET', '/audio') },
        });

        expect(hit).toHaveBeenCalledTimes(1);
    });
});
