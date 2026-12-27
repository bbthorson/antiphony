import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { P256Keypair } from '@atproto/crypto';
import { createTestDatabase, type TestDatabase } from './testing/pglite.js';
import {
    createPostgresReplayGuard,
    verifyAtprotoServiceAuth,
} from '../../../lib/atproto-service-auth.js';

function b64url(input: Uint8Array | string): string {
    const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signJwt(
    keypair: P256Keypair,
    claims: Record<string, unknown>,
): Promise<string> {
    const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const payload = b64url(JSON.stringify(claims));
    const sig = await keypair.sign(new TextEncoder().encode(`${header}.${payload}`));
    return `${header}.${payload}.${b64url(sig)}`;
}

const AUD = 'did:web:api.antiphony.dev';
const LXM = 'dev.antiphony.audio.getPost';
const ISS_A = 'did:web:tenant-a.example.com';
const ISS_B = 'did:web:tenant-b.example.com';
const NOW = 1_760_000_000;

describe('PostgresReplayGuard & seen_tokens sweep', () => {
    let db: TestDatabase;

    beforeAll(async () => {
        db = await createTestDatabase();
    });

    afterAll(async () => {
        await db.close();
    });

    beforeEach(async () => {
        await db.truncate();
    });

    it('persists ${iss} ${jti}, rejects replays, and scopes jti per issuer', async () => {
        const keyA = await P256Keypair.create();
        const keyB = await P256Keypair.create();
        const replayGuard = createPostgresReplayGuard(db);

        const tokA = await signJwt(keyA, {
            iss: ISS_A,
            aud: AUD,
            lxm: LXM,
            iat: NOW,
            exp: NOW + 60,
            jti: 'shared-jti',
        });
        const tokB = await signJwt(keyB, {
            iss: ISS_B,
            aud: AUD,
            lxm: LXM,
            iat: NOW,
            exp: NOW + 60,
            jti: 'shared-jti',
        });

        const first = await verifyAtprotoServiceAuth(tokA, {
            expectedAudience: AUD,
            expectedLxm: LXM,
            nowSec: NOW,
            resolveDidKey: async () => keyA.did(),
            replayGuard,
        });
        expect(first.ok).toBe(true);

        const replay = await verifyAtprotoServiceAuth(tokA, {
            expectedAudience: AUD,
            expectedLxm: LXM,
            nowSec: NOW,
            resolveDidKey: async () => keyA.did(),
            replayGuard,
        });
        expect(replay).toEqual({ ok: false, reason: 'replayed' });

        const otherIssuer = await verifyAtprotoServiceAuth(tokB, {
            expectedAudience: AUD,
            expectedLxm: LXM,
            nowSec: NOW,
            resolveDidKey: async () => keyB.did(),
            replayGuard,
        });
        expect(otherIssuer.ok).toBe(true);

        const rows = await db.query<{ id: string; expires_at: string | number }>(
            'select id, expires_at from seen_tokens order by id',
        );
        expect(rows.map((r) => r.id)).toEqual([`${ISS_A} shared-jti`, `${ISS_B} shared-jti`]);
        expect(Number(rows[0]!.expires_at)).toBe(NOW + 90);
    });

    it('allows exactly one winner under concurrent claims for the same JWT', async () => {
        const key = await P256Keypair.create();
        const replayGuard = createPostgresReplayGuard(db);
        const token = await signJwt(key, {
            iss: ISS_A,
            aud: AUD,
            lxm: LXM,
            iat: NOW,
            exp: NOW + 60,
            jti: 'race-jti',
        });

        const opts = {
            expectedAudience: AUD,
            expectedLxm: LXM,
            nowSec: NOW,
            resolveDidKey: async () => key.did(),
            replayGuard,
        };
        const [r1, r2] = await Promise.all([
            verifyAtprotoServiceAuth(token, opts),
            verifyAtprotoServiceAuth(token, opts),
        ]);
        const outcomes = [r1, r2];
        expect(outcomes.filter((r) => r.ok)).toHaveLength(1);
        expect(outcomes.filter((r) => !r.ok && r.reason === 'replayed')).toHaveLength(1);
    });

    it('accepts a token without jti and writes nothing to seen_tokens', async () => {
        const key = await P256Keypair.create();
        const replayGuard = createPostgresReplayGuard(db);
        const token = await signJwt(key, {
            iss: ISS_A,
            aud: AUD,
            lxm: LXM,
            iat: NOW,
            exp: NOW + 60,
        });

        const res = await verifyAtprotoServiceAuth(token, {
            expectedAudience: AUD,
            expectedLxm: LXM,
            nowSec: NOW,
            resolveDidKey: async () => key.did(),
            replayGuard,
        });
        expect(res.ok).toBe(true);
        const rows = await db.query<{ id: string }>('select id from seen_tokens');
        expect(rows).toEqual([]);
    });

    it('sweeps expired seen_tokens rows older than the 60s grace window via antiphony_sweep_expired()', async () => {
        const nowSec = Math.floor(Date.now() / 1000);
        await db.query(
            `insert into seen_tokens (id, expires_at) values
                ($1, $2),
                ($3, $4),
                ($5, $6)`,
            [
                'expired-old', nowSec - 120,
                'expired-grace', nowSec - 30,
                'still-live', nowSec + 300,
            ],
        );

        const swept = await db.query<{ swept_table: string; deleted: string | number }>(
            'select * from antiphony_sweep_expired()',
        );
        const seenRow = swept.find((r) => r.swept_table === 'seen_tokens');
        expect(seenRow).toBeDefined();
        expect(Number(seenRow!.deleted)).toBe(1);

        const remaining = await db.query<{ id: string }>('select id from seen_tokens order by id');
        expect(remaining.map((r) => r.id)).toEqual(['expired-grace', 'still-live']);
    });
});
