import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { loadMigrations } from '../../../../migrations/load.js';

const VOXPOP_DID = 'did:web:did.voxpop.audio';

describe('migration 0014: migrate legacy voxpop origin_app_id to app DID', () => {
    async function databaseAt0013(): Promise<{ pg: PGlite; apply0014: () => Promise<void> }> {
        const pg = await PGlite.create();
        const all = loadMigrations();
        const at = all.findIndex((m) => m.filename.startsWith('0014_'));
        for (const m of all.slice(0, at)) await pg.exec(m.sql);
        return { pg, apply0014: async () => void (await pg.exec(all[at].sql)) };
    }

    const createdAt = '2026-10-20T00:00:00.000Z';

    it('re-keys all voxpop rows across tenant-scoped tables, handles FK + duplicate conflicts, and leaves other tenants untouched', async () => {
        const { pg, apply0014 } = await databaseAt0013();
        const groupDid = 'did:plc:group0000000000000000000';
        const otherDid = 'did:web:did.bardcast.app';

        // Seed tenant_dids
        await pg.query(`insert into tenant_dids (did, origin_app_id, role) values ($1, 'voxpop', 'group')`, [groupDid]);

        // Seed spaces: one under app DID, one under groupDid, one already duplicated under VOXPOP_DID, and one for another tenant
        await pg.query(
            `insert into spaces (origin_app_id, authority, space_type, skey, read_policy, write_policy)
             values
               ('voxpop', '', 'audio.voxpop.space.replies', 'p1', 'member-list', 'member-list'),
               ('voxpop', $1, 'audio.voxpop.space.replies', 'p2', 'member-list', 'member-list'),
               ('voxpop', '', 'audio.voxpop.space.replies', 'dup', 'member-list', 'member-list'),
               ($2, '', 'audio.voxpop.space.replies', 'dup', 'public', 'public'),
               ($3, '', 'audio.bardcast.space.show', 's1', 'public', 'public')`,
            [groupDid, VOXPOP_DID, otherDid],
        );

        // Seed posts (flat prompt, placed reply in app space, placed reply in group space, placed reply in conflicted space, and another tenant's post)
        const promptRecord = { id: 'p1', cid: 'bafyreip1', kind: 'prompt', authorId: 'u1', text: 'hi', createdAt };
        const replyRef = {
            root: { uri: `at://${VOXPOP_DID}/dev.antiphony.audio.post/p1`, cid: 'bafyreip1' },
            parent: { uri: `at://${VOXPOP_DID}/dev.antiphony.audio.post/p1`, cid: 'bafyreip1' },
        };
        const reply1 = {
            id: 'r1',
            cid: 'bafyreir1',
            kind: 'reply',
            authorId: 'u2',
            rootAuthorId: 'u1',
            text: '',
            createdAt,
            reply: replyRef,
            space: { type: 'audio.voxpop.space.replies', skey: 'p1', authorSegment: VOXPOP_DID },
        };
        const reply2 = {
            id: 'r2',
            cid: 'bafyreir2',
            kind: 'reply',
            authorId: 'u2',
            rootAuthorId: 'u1',
            text: '',
            createdAt,
            reply: replyRef,
            authority: groupDid,
            space: { type: 'audio.voxpop.space.replies', skey: 'p2', authorSegment: groupDid },
        };
        const replyDup = {
            id: 'rdup',
            cid: 'bafyreidup',
            kind: 'reply',
            authorId: 'u2',
            rootAuthorId: 'u1',
            text: '',
            createdAt,
            reply: replyRef,
            space: { type: 'audio.voxpop.space.replies', skey: 'dup', authorSegment: VOXPOP_DID },
        };
        const otherPost = { id: 'o1', cid: 'bafyreio1', kind: 'prompt', authorId: 'u9', text: 'other', createdAt };

        for (const [tenant, rec] of [
            ['voxpop', promptRecord],
            ['voxpop', reply1],
            ['voxpop', reply2],
            ['voxpop', replyDup],
            [otherDid, otherPost],
        ] as const) {
            await pg.query(
                `insert into posts (id, origin_app_id, record, created_at) values ($1, $2, $3::jsonb, $4)`,
                [rec.id, tenant, JSON.stringify(rec), createdAt],
            );
        }

        // Seed deleted_posts, blob_deletions, audio_transcripts, audio_assessments (including conflict rows)
        await pg.query(
            `insert into deleted_posts (origin_app_id, post_id, uri, kind)
             values
               ('voxpop', 'd1', 'at://did:web:did.voxpop.audio/dev.antiphony.audio.post/d1', 'prompt'),
               ('voxpop', 'd2', 'at://did:web:did.voxpop.audio/dev.antiphony.audio.post/d2', 'prompt'),
               ($1, 'd2', 'at://did:web:did.voxpop.audio/dev.antiphony.audio.post/d2', 'prompt')`,
            [VOXPOP_DID],
        );
        await pg.query(
            `insert into blob_deletions (origin_app_id, cid) values ('voxpop', 'cid1'), ('voxpop', 'cid2'), ($1, 'cid2')`,
            [VOXPOP_DID],
        );
        const transcriptRec = (id: string, uri: string) =>
            JSON.stringify({ id, subject: { uri, cid: 'bafy' }, transcript: { segments: [] }, createdAt });
        await pg.query(
            `insert into audio_transcripts (id, origin_app_id, record, created_at)
             values
               ('t1', 'voxpop', $1::jsonb, $3),
               ('t2old', 'voxpop', $2::jsonb, $3),
               ('t2new', $4, $2::jsonb, $3)`,
            [
                transcriptRec('t1', `at://${VOXPOP_DID}/dev.antiphony.audio.post/p1`),
                transcriptRec('t2', `at://${VOXPOP_DID}/dev.antiphony.audio.post/rdup`),
                createdAt,
                VOXPOP_DID,
            ],
        );
        await pg.query(
            `insert into audio_assessments (id, origin_app_id, record, created_at)
             values
               ('a1', 'voxpop', $1::jsonb, $3),
               ('a2old', 'voxpop', $2::jsonb, $3),
               ('a2new', $4, $2::jsonb, $3)`,
            [
                JSON.stringify({ subject: { uri: `at://${VOXPOP_DID}/dev.antiphony.audio.post/p1`, cid: 'bafy' }, createdAt }),
                JSON.stringify({ subject: { uri: `at://${VOXPOP_DID}/dev.antiphony.audio.post/rdup`, cid: 'bafy' }, createdAt }),
                createdAt,
                VOXPOP_DID,
            ],
        );

        await apply0014();

        // Verify posts
        const posts = (await pg.query<{ id: string; origin_app_id: string }>('select id, origin_app_id from posts order by id')).rows;
        expect(posts).toEqual([
            { id: 'o1', origin_app_id: otherDid },
            { id: 'p1', origin_app_id: VOXPOP_DID },
            { id: 'r1', origin_app_id: VOXPOP_DID },
            { id: 'r2', origin_app_id: VOXPOP_DID },
            { id: 'rdup', origin_app_id: VOXPOP_DID },
        ]);

        // Verify spaces (including that the newer VOXPOP_DID 'dup' row won)
        const spaces = (
            await pg.query<{ origin_app_id: string; skey: string; read_policy: string }>(
                'select origin_app_id, skey, read_policy from spaces order by skey',
            )
        ).rows;
        expect(spaces).toEqual([
            { origin_app_id: VOXPOP_DID, skey: 'dup', read_policy: 'public' },
            { origin_app_id: VOXPOP_DID, skey: 'p1', read_policy: 'member-list' },
            { origin_app_id: VOXPOP_DID, skey: 'p2', read_policy: 'member-list' },
            { origin_app_id: otherDid, skey: 's1', read_policy: 'public' },
        ]);

        // Verify tenant_dids
        const dids = (await pg.query<{ did: string; origin_app_id: string }>('select did, origin_app_id from tenant_dids')).rows;
        expect(dids).toEqual([{ did: groupDid, origin_app_id: VOXPOP_DID }]);

        // Verify transcripts & assessments
        const transcripts = (
            await pg.query<{ id: string; origin_app_id: string }>('select id, origin_app_id from audio_transcripts order by id')
        ).rows;
        expect(transcripts).toEqual([
            { id: 't1', origin_app_id: VOXPOP_DID },
            { id: 't2new', origin_app_id: VOXPOP_DID },
        ]);

        const assessments = (
            await pg.query<{ id: string; origin_app_id: string }>('select id, origin_app_id from audio_assessments order by id')
        ).rows;
        expect(assessments).toEqual([
            { id: 'a1', origin_app_id: VOXPOP_DID },
            { id: 'a2new', origin_app_id: VOXPOP_DID },
        ]);

        // Verify FKs are still enforced after migration
        await expect(
            pg.query(
                `insert into posts (id, origin_app_id, record, created_at) values ('bad', $1, $2::jsonb, $3)`,
                [
                    VOXPOP_DID,
                    JSON.stringify({
                        id: 'bad',
                        cid: 'bafy',
                        kind: 'reply',
                        authorId: 'u1',
                        rootAuthorId: 'u1',
                        text: '',
                        createdAt,
                        reply: replyRef,
                        space: { type: 'audio.voxpop.space.replies', skey: 'nonexistent', authorSegment: VOXPOP_DID },
                    }),
                    createdAt,
                ],
            ),
        ).rejects.toThrow(/posts_space_exists/);

        await pg.close();
    }, 60_000);
});
