import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { loadMigrations } from '../../../../migrations/load.js';
import { hydrateRows, type PostRow } from './record-mapping.js';
import { getAppDid } from '../../../lib/app-did.js';

const VOXPOP_DID = 'did:web:did.voxpop.audio';

describe('migration 0015: sync posts.record.originAppId with posts.origin_app_id', () => {
    async function databaseAt0014(): Promise<{ pg: PGlite; apply0015: () => Promise<void> }> {
        const pg = await PGlite.create();
        const all = loadMigrations();
        const at = all.findIndex((m) => m.filename.startsWith('0015_'));
        for (const m of all.slice(0, at)) await pg.exec(m.sql);
        return { pg, apply0015: async () => void (await pg.exec(all[at].sql)) };
    }

    it('updates stale record.originAppId so hydrateRows and getAppDid succeed', async () => {
        const { pg, apply0015 } = await databaseAt0014();
        const createdAt = '2026-10-20T00:00:00.000Z';

        // Simulate a row whose column was migrated by 0014 to VOXPOP_DID while JSONB still holds 'voxpop'.
        await pg.query(
            `insert into posts (id, origin_app_id, record, created_at) values ($1, $2, $3::jsonb, $4)`,
            [
                '3kprompt00001',
                VOXPOP_DID,
                JSON.stringify({
                    id: '3kprompt00001',
                    cid: 'bafyreip1',
                    originAppId: 'voxpop',
                    kind: 'prompt',
                    authorId: 'u1',
                    text: 'hello',
                    createdAt,
                }),
                createdAt,
            ],
        );

        await apply0015();

        const rows = (
            await pg.query<PostRow>('select record, processing, lease_until from posts where id = $1', [
                '3kprompt00001',
            ])
        ).rows;
        const hydrated = hydrateRows(rows);
        expect(hydrated).toHaveLength(1);
        expect(hydrated[0].originAppId).toBe(VOXPOP_DID);
        expect(getAppDid(hydrated[0].originAppId)).toBe(VOXPOP_DID);

        await pg.close();
    }, 60_000);
});
