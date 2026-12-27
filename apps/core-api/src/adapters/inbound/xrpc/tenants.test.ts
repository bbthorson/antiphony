import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../outbound/postgres/testing/pglite.js';
import { createFakeBucket } from '../../outbound/r2/testing/fake-bucket.js';

let db: TestDatabase;
let bucket: ReturnType<typeof createFakeBucket>;

vi.mock('../../outbound/postgres/client.js', () => ({
    neonSqlClient: () => db,
}));

vi.mock('../../../middleware/rate-limit.js', () => ({
    RATE_LIMITS: { read: {}, write: {}, readAggregate: {}, writeAggregate: {}, burst: {}, expensive: {}, hourly: {} },
    rateLimit: () => async (_c: unknown, next: () => Promise<void>) => {
        await next();
    },
    actingActorKey: () => 'actor',
    readCallerKey: () => 'actor',
}));

process.env.LOG_LEVEL = 'silent';
process.env.ANTIPHONY_PUBLIC_BASE_URL = 'https://api.antiphony.dev';

const { app } = await import('../../../app.js');
const { seedTestTenant, testAuthHeader, resetTestTenants } = await import('../../../lib/testing/test-auth.js');

const VOXPOP_DID = 'did:web:did.voxpop.audio';
const UNLISTED_DID = 'did:web:stranger.example';

const bindings = () => ({
    DATABASE_URL: 'postgresql://pglite/antiphony',
    BLOBS: bucket,
    ANTIPHONY_R2_BUCKET: 'antiphony-r2-bucket',
});

describe('ATProto-native tenant registration (dev.antiphony.tenant.register / getRegistration)', () => {
    beforeAll(async () => {
        db = await createTestDatabase();
    });
    afterAll(async () => {
        await db.close();
    });
    beforeEach(async () => {
        await db.truncate();
        bucket = createFakeBucket();
        resetTestTenants();
    });

    it('rejects getRegistration with 403 before an allowlisted DID calls register', async () => {
        await seedTestTenant(VOXPOP_DID, { registered: false });
        const path = '/xrpc/dev.antiphony.tenant.getRegistration';
        const res = await app().request(
            path,
            { headers: { authorization: await testAuthHeader(VOXPOP_DID, 'GET', path) } },
            bindings(),
        );
        expect(res.status).toBe(403);
    });

    it('rejects register with 403 for a DID not in ANTIPHONY_ALLOWED_APP_DIDS', async () => {
        await seedTestTenant(UNLISTED_DID, { registered: false });
        // Remove UNLISTED_DID from allowlist while keeping its DID key cached.
        process.env.ANTIPHONY_ALLOWED_APP_DIDS = VOXPOP_DID;

        const path = '/xrpc/dev.antiphony.tenant.register';
        const res = await app().request(
            path,
            {
                method: 'POST',
                headers: {
                    authorization: await testAuthHeader(UNLISTED_DID, 'POST', path),
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ displayName: 'Stranger' }),
            },
            bindings(),
        );
        expect(res.status).toBe(403);
    });

    it('allows an allowlisted DID to self-register, update webhookUrl, and read back registration', async () => {
        await seedTestTenant(VOXPOP_DID, { registered: false });

        const regPath = '/xrpc/dev.antiphony.tenant.register';
        const regRes = await app().request(
            regPath,
            {
                method: 'POST',
                headers: {
                    authorization: await testAuthHeader(VOXPOP_DID, 'POST', regPath),
                    'content-type': 'application/json',
                },
                body: JSON.stringify({
                    displayName: 'VoxPop',
                    webhookUrl: 'https://api.voxpop.audio/webhooks/antiphony',
                }),
            },
            bindings(),
        );
        expect(regRes.status).toBe(200);
        const created = (await regRes.json()) as { did: string; displayName: string; webhookUrl: string };
        expect(created.did).toBe(VOXPOP_DID);
        expect(created.displayName).toBe('VoxPop');
        expect(created.webhookUrl).toBe('https://api.voxpop.audio/webhooks/antiphony');

        const getPath = '/xrpc/dev.antiphony.tenant.getRegistration';
        const getRes = await app().request(
            getPath,
            { headers: { authorization: await testAuthHeader(VOXPOP_DID, 'GET', getPath) } },
            bindings(),
        );
        expect(getRes.status).toBe(200);
        expect(await getRes.json()).toEqual(created);
    });

    it('rejects a replayed JWT carrying jti while still accepting a token without jti', async () => {
        await seedTestTenant(VOXPOP_DID, { registered: false });

        const regPath = '/xrpc/dev.antiphony.tenant.register';
        const authHeader = await testAuthHeader(VOXPOP_DID, 'POST', regPath);

        const first = await app().request(
            regPath,
            {
                method: 'POST',
                headers: { authorization: authHeader, 'content-type': 'application/json' },
                body: JSON.stringify({ displayName: 'VoxPop' }),
            },
            bindings(),
        );
        expect(first.status).toBe(200);

        const replay = await app().request(
            regPath,
            {
                method: 'POST',
                headers: { authorization: authHeader, 'content-type': 'application/json' },
                body: JSON.stringify({ displayName: 'VoxPop' }),
            },
            bindings(),
        );
        expect(replay.status).toBe(401);

        const withoutJti = await testAuthHeader(VOXPOP_DID, 'POST', regPath, { jti: false });
        const legacyRes = await app().request(
            regPath,
            {
                method: 'POST',
                headers: { authorization: withoutJti, 'content-type': 'application/json' },
                body: JSON.stringify({ displayName: 'VoxPop' }),
            },
            bindings(),
        );
        expect(legacyRes.status).toBe(200);
    });
});
