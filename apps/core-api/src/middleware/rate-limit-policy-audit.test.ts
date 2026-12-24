import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { app } from '../app.js';

const keys: string[] = [];
let verdict: 'under' | 'over' = 'under';

vi.mock('../composition.js', () => ({
    servicesFor: () => ({
        rateLimitStore: {
            hit: async (key: string) => {
                keys.push(key);
                return verdict;
            },
        },
        audioPostService: {
            getPostView: async () => null,
            getPostsForAuthor: async () => [],
            getReplies: async () => [],
            createPost: async () => ({ id: 'p1', cid: 'bafy123' }),
            setProcessing: async () => null,
        },
        audioUploadService: {
            uploadFile: async () => ({ cid: 'bafy123', mimeType: 'audio/mp4', size: 100 }),
        },
        idempotencyStore: {
            claim: async () => 'claimed' as const,
            release: async () => {},
            settle: async () => {},
        },
        blobStore: {
            put: async () => {},
        },
    }),
}));

vi.mock('../lib/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    correlationId: () => 'req-123',
}));

const TENANT_DID = 'did:web:did.voxpop.audio';
const CLIENT_IP = '203.0.113.42';

describe('rate limit policy audit — authenticated routes must not key on bare IP', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        keys.length = 0;
        const { resetTestTenants, seedTestTenant } = await import('../lib/testing/test-auth.js');
        resetTestTenants();
        await seedTestTenant(TENANT_DID);
        process.env.CLIENT_IP_SOURCE = 'cf';
        const { resetRateLimitCircuitForTest } = await import('./rate-limit.js');
        resetRateLimitCircuitForTest();
    });

    afterEach(() => {
        delete process.env.CLIENT_IP_SOURCE;
    });

    it('asserts XRPC listPosts keys with actor and aggregate, never bare IP', async () => {
        const { testAuthHeader } = await import('../lib/testing/test-auth.js');
        const a = app();
        await a.request('/xrpc/dev.antiphony.audio.listPosts', {
            headers: {
                authorization: await testAuthHeader(TENANT_DID, 'GET', '/xrpc/dev.antiphony.audio.listPosts'),
                'x-antiphony-acting-actor': 'user-alice',
                'cf-connecting-ip': CLIENT_IP,
            },
        });

        expect(keys).toContain(`ratelimit_read_${TENANT_DID}:user-alice`);
        expect(keys).toContain(`ratelimit_readAggregate_${CLIENT_IP}`);
        expect(keys).not.toContain(`ratelimit_read_${CLIENT_IP}`);
    });

    it('asserts viewer-less XRPC getPost keys on originAppId, never bare IP', async () => {
        const { testAuthHeader } = await import('../lib/testing/test-auth.js');
        const a = app();
        await a.request('/xrpc/dev.antiphony.audio.getPost?id=p1', {
            headers: {
                authorization: await testAuthHeader(TENANT_DID, 'GET', '/xrpc/dev.antiphony.audio.getPost'),
                'cf-connecting-ip': CLIENT_IP,
            },
        });

        expect(keys).toContain(`ratelimit_read_${TENANT_DID}`);
        expect(keys).toContain(`ratelimit_readAggregate_${CLIENT_IP}`);
        expect(keys).not.toContain(`ratelimit_read_${CLIENT_IP}`);
    });

    it('asserts XRPC query routes key with actor and aggregate, never bare IP', async () => {
        const { testAuthHeader } = await import('../lib/testing/test-auth.js');
        const a = app();
        await a.request('/xrpc/dev.antiphony.audio.getPost?id=p1', {
            headers: {
                authorization: await testAuthHeader(TENANT_DID, 'GET', '/xrpc/dev.antiphony.audio.getPost'),
                'x-antiphony-acting-actor': 'user-alice',
                'cf-connecting-ip': CLIENT_IP,
            },
        });

        expect(keys).toContain(`ratelimit_read_${TENANT_DID}:user-alice`);
        expect(keys).toContain(`ratelimit_readAggregate_${CLIENT_IP}`);
        expect(keys).not.toContain(`ratelimit_read_${CLIENT_IP}`);
    });

    it('asserts XRPC procedure routes key with actor and aggregate, never bare IP', async () => {
        const { testAuthHeader } = await import('../lib/testing/test-auth.js');
        const a = app();
        await a.request('/xrpc/dev.antiphony.audio.createPost', {
            method: 'POST',
            headers: {
                authorization: await testAuthHeader(TENANT_DID, 'POST', '/xrpc/dev.antiphony.audio.createPost'),
                'x-antiphony-acting-actor': 'user-alice',
                'cf-connecting-ip': CLIENT_IP,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                text: 'hello',
                embed: {
                    $type: 'dev.antiphony.embed.audio',
                    audio: {
                        $type: 'blob',
                        ref: { $link: 'bafy123' },
                        mimeType: 'audio/mp4',
                        size: 1000,
                    },
                },
            }),
        });

        expect(keys).toContain(`ratelimit_write_${TENANT_DID}:user-alice`);
        expect(keys).toContain(`ratelimit_writeAggregate_${CLIENT_IP}`);
        expect(keys).not.toContain(`ratelimit_write_${CLIENT_IP}`);
    });

    it('asserts XRPC uploadAudio keys with actor, never bare IP', async () => {
        const { testAuthHeader } = await import('../lib/testing/test-auth.js');
        const a = app();

        await a.request('/xrpc/dev.antiphony.audio.uploadAudio', {
            method: 'POST',
            headers: {
                authorization: await testAuthHeader(TENANT_DID, 'POST', '/xrpc/dev.antiphony.audio.uploadAudio'),
                'x-antiphony-acting-actor': 'user-alice',
                'cf-connecting-ip': CLIENT_IP,
                'content-type': 'audio/mp4',
            },
            body: new Uint8Array(100),
        });

        expect(keys).toContain(`ratelimit_hourly_${TENANT_DID}:user-alice`);
        expect(keys).toContain(`ratelimit_writeAggregate_${CLIENT_IP}`);
        expect(keys).not.toContain(`ratelimit_hourly_${CLIENT_IP}`);
    });
});

describe('rate limit policy audit — the IP limit runs before authentication', () => {
    afterEach(() => {
        verdict = 'under';
        delete process.env.CLIENT_IP_SOURCE;
    });

    it('answers 429, not 401, on every credentialed XRPC route once the IP is over', async () => {
        const { resetRateLimitCircuitForTest } = await import('./rate-limit.js');
        resetRateLimitCircuitForTest();
        process.env.CLIENT_IP_SOURCE = 'cf';
        const a = app();
        const routes = new Map(
            a.routes
                .filter((r) => r.path.startsWith('/xrpc/dev.antiphony.') && ['GET', 'POST'].includes(r.method))
                .map((r) => [r.path, r.method]),
        );
        const request = (path: string, method: string) =>
            a.request(path, { method, headers: { 'cf-connecting-ip': CLIENT_IP } });

        let credentialed = 0;
        for (const [path, method] of routes) {
            verdict = 'under';
            if ((await request(path, method)).status !== 401) continue;
            credentialed++;
            verdict = 'over';
            expect((await request(path, method)).status, path).toBe(429);
        }
        expect(credentialed).toBeGreaterThan(20);
    });
});
