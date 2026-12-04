import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TenantStats } from 'shared/types/stats';

const zero = { posts: 0, prompts: 0, replies: 0 };
const STATS: TenantStats = {
    posts: {
        totals: { posts: 4182, prompts: 1204, replies: 2978 },
        windows: {
            last24h: { posts: 37, prompts: 4, replies: 33 },
            last7d: { posts: 291, prompts: 26, replies: 265 },
        },
    },
    remotePosts: { totals: zero, windows: { last24h: zero, last7d: zero } },
    asOf: '2026-11-11T14:02:11.000Z',
};

const tenantStatsService = { getStats: vi.fn() };

vi.mock('../../../composition.js', () => ({
    servicesFor: () => ({
        tenantStatsService,
        rateLimitStore: { hit: async () => 'under' as const },
    }),
}));

const TENANT_DID = 'did:web:test-app.example';
process.env.LOG_LEVEL = 'silent';

const { app } = await import('../../../app.js');
const { seedTestTenant, testAuthHeader } = await import('../../../lib/testing/test-auth.js');
await seedTestTenant(TENANT_DID);

const STATS_PATH = '/xrpc/dev.antiphony.tenant.getStats';
const auth = async () => ({ authorization: await testAuthHeader(TENANT_DID, 'GET', STATS_PATH) });
const get = async (headers?: Record<string, string>) =>
    app().request(STATS_PATH, { headers: headers ?? (await auth()) });

beforeEach(() => {
    tenantStatsService.getStats.mockReset();
    tenantStatsService.getStats.mockResolvedValue(STATS);
});

describe('dev.antiphony.tenant.getStats', () => {
    it('needs a service JWT, and answers in the XRPC dialect without one', async () => {
        const res = await get({});
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ error: 'AuthenticationRequired' });
        expect(tenantStatsService.getStats).not.toHaveBeenCalled();
    });

    it('answers the bare body, for the tenant the token names, with no acting actor', async () => {
        const res = await get();

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual(STATS);
        expect(body).not.toHaveProperty('success');
        expect(tenantStatsService.getStats).toHaveBeenCalledWith(TENANT_DID);
    });

    it('ignores an acting actor rather than refusing it', async () => {
        const res = await get({ ...(await auth()), 'x-antiphony-acting-actor': 'someone' });
        expect(res.status).toBe(200);
        expect(tenantStatsService.getStats).toHaveBeenCalledWith(TENANT_DID);
    });

    it('takes no parameters: anything in the query string is not passed on', async () => {
        const res = await app().request(`${STATS_PATH}?originAppId=another-app&from=2026-01-01`, {
            headers: await auth(),
        });
        expect(res.status).toBe(200);
        expect(tenantStatsService.getStats).toHaveBeenCalledWith(TENANT_DID);
    });
});
