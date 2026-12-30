import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../adapters/outbound/postgres/testing/pglite.js';
import { postgresAudioPostDependencies } from './audio-posts-dependencies.js';
import { cidForRecord } from '../../lib/cid.js';
import type { AudioPostRecord } from 'shared/types/audio';

// `getAppDid` reads the boot-validated pin snapshot, which is not under test.
vi.mock('../../lib/app-did.js', () => ({
    getAppDid: () => 'did:web:example.com',
}));

/**
 * Postgres `AudioPostDependencies` against real Postgres 18 (PGlite).
 *
 * Weighted toward the three design points of the binding — keyset
 * pagination, the un-chunked transcript lookup, and the record/processing
 * column split — plus the CID round-trip the schema's § Open calls for.
 */

function post(over: Partial<AudioPostRecord> = {}): AudioPostRecord {
    return {
        id: 'aaaaaaaaaaaaa',
        cid: 'bafyreiaaa',
        originAppId: 'vox-pop',
        authorId: 'user-1',
        kind: 'prompt',
        text: 'hello',
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        ...over,
    } as AudioPostRecord;
}

function reply(id: string, over: Partial<AudioPostRecord> = {}): AudioPostRecord {
    return post({
        id,
        kind: 'reply',
        rootAuthorId: 'user-root',
        reply: {
            root: { uri: 'at://did:web:example.com/c/root', cid: 'bafyreiroot' },
            parent: { uri: 'at://did:web:example.com/c/parent', cid: 'bafyreiparent' },
        },
        ...over,
    });
}

describe('postgresAudioPostDependencies', () => {
    let db: TestDatabase;
    let deps: ReturnType<typeof postgresAudioPostDependencies>;

    beforeAll(async () => {
        db = await createTestDatabase();
        deps = postgresAudioPostDependencies(db, { stat: async () => null });
    });
    afterAll(async () => db.close());
    beforeEach(async () => db.truncate());

    describe('savePost / getPostById', () => {
        it('round-trips a plain post', async () => {
            const p = post();
            await deps.savePost(p);
            await expect(deps.getPostById('vox-pop', p.id)).resolves.toEqual(p);
        });

        it('hides a post belonging to another tenant', async () => {
            await deps.savePost(post());
            await expect(deps.getPostById('other-app', 'aaaaaaaaaaaaa')).resolves.toBeNull();
        });

        it('round-trips processing state across the column split', async () => {
            // The split is the part most likely to break silently: a record
            // reassembled without its `processing` key parses fine and simply
            // looks like a post that never requested processing.
            const p = post({
                processing: {
                    transcribe: 'ready',
                    waveform: 'pending',
                    reprocess: true,
                    processedBlobCid: 'bafkreiprocessed',
                    processedDurationMs: 4200,
                    updatedAt: new Date('2026-08-02T00:00:00.000Z'),
                },
            });
            await deps.savePost(p);
            const read = await deps.getPostById('vox-pop', p.id);
            expect(read?.processing).toEqual(p.processing);
        });

        it('stores the lease in its own column, not in the processing jsonb', async () => {
            const leaseUntil = new Date('2026-08-02T01:00:00.000Z');
            await deps.savePost(
                post({
                    processing: { transcribe: 'pending', updatedAt: new Date(), leaseUntil },
                }),
            );
            const [row] = await db.query<{ processing: Record<string, unknown>; lease_until: Date }>(
                'select processing, lease_until from posts',
            );
            expect(row.processing).not.toHaveProperty('leaseUntil');
            expect(new Date(row.lease_until).toISOString()).toBe(leaseUntil.toISOString());

            // …and comes back merged.
            const read = await deps.getPostById('vox-pop', 'aaaaaaaaaaaaa');
            expect(read?.processing?.leaseUntil).toEqual(leaseUntil);
        });

        it('does not clobber processing state when re-saving a record without it', async () => {
            // The hazard the upsert's `coalesce` guards: a whole-record write
            // would wipe the worker's column here.
            await deps.savePost(
                post({ processing: { transcribe: 'ready', updatedAt: new Date() } }),
            );
            await deps.savePost(post({ text: 'edited' }));
            const read = await deps.getPostById('vox-pop', 'aaaaaaaaaaaaa');
            expect(read?.text).toBe('edited');
            expect(read?.processing?.transcribe).toBe('ready');
        });

        it('rejects a record whose kind contradicts its reply fields', async () => {
            // The Zod refine is mirrored by a CHECK constraint, so the database
            // refuses what the schema refuses.
            await expect(
                deps.savePost({ ...post(), kind: 'reply' } as AudioPostRecord),
            ).rejects.toThrow();
        });
    });

    describe('pagination', () => {
        const ids = ['aaaaaaaaaaaa1', 'aaaaaaaaaaaa2', 'aaaaaaaaaaaa3', 'aaaaaaaaaaaa4'];

        beforeEach(async () => {
            for (const [i, id] of ids.entries()) {
                await deps.savePost(
                    post({ id, createdAt: new Date(Date.UTC(2026, 7, i + 1)) }),
                );
            }
        });

        it('lists newest first', async () => {
            const page = await deps.queryByAuthor('vox-pop', 'user-1');
            expect(page.map((p) => p.id)).toEqual([...ids].reverse());
        });

        it('pages forward with a cursor without repeating or dropping', async () => {
            const first = await deps.queryByAuthor('vox-pop', 'user-1', { limit: 2 });
            expect(first.map((p) => p.id)).toEqual(['aaaaaaaaaaaa4', 'aaaaaaaaaaaa3']);

            const second = await deps.queryByAuthor('vox-pop', 'user-1', {
                limit: 2,
                cursorId: first[first.length - 1].id,
            });
            expect(second.map((p) => p.id)).toEqual(['aaaaaaaaaaaa2', 'aaaaaaaaaaaa1']);
        });

        it('ignores a cursor pointing at a row that does not exist', async () => {
            // A stale cursor starts the page over. Without the `not exists` arm the row-comparison against an empty subquery
            // is NULL and the page comes back silently empty.
            const page = await deps.queryByAuthor('vox-pop', 'user-1', {
                cursorId: 'zzzzzzzzzzzzz',
            });
            expect(page).toHaveLength(4);
        });

        it('filters by kind', async () => {
            await deps.savePost(reply('bbbbbbbbbbbb1'));
            const prompts = await deps.queryByAuthor('vox-pop', 'user-1', { kind: 'prompt' });
            const replies = await deps.queryByAuthor('vox-pop', 'user-1', { kind: 'reply' });
            expect(prompts).toHaveLength(4);
            expect(replies).toHaveLength(1);
        });

        it('scopes every list by tenant', async () => {
            await expect(deps.queryByAuthor('other-app', 'user-1')).resolves.toHaveLength(0);
        });
    });

    describe('queryReplies', () => {
        it('returns oldest first — thread reading order', async () => {
            for (const [i, id] of ['ccccccccccc01', 'ccccccccccc02', 'ccccccccccc03'].entries()) {
                await deps.savePost(reply(id, { createdAt: new Date(Date.UTC(2026, 7, i + 1)) }));
            }
            const page = await deps.queryReplies(
                'vox-pop',
                'at://did:web:example.com/c/parent',
            );
            expect(page.map((p) => p.id)).toEqual([
                'ccccccccccc01',
                'ccccccccccc02',
                'ccccccccccc03',
            ]);
        });
    });

    describe('queryByRootAuthor', () => {
        it('returns only replies whose root author matches', async () => {
            await deps.savePost(reply('ddddddddddd01'));
            await deps.savePost(reply('ddddddddddd02', { rootAuthorId: 'someone-else' }));
            const page = await deps.queryByRootAuthor('vox-pop', 'user-root');
            expect(page.map((p) => p.id)).toEqual(['ddddddddddd01']);
        });
    });

    describe('getTranscriptsBySubjectUris', () => {
        const at = (uri: string, originAppId = 'app') => ({ originAppId, uri });

        async function insertTranscript(id: string, uri: string, tenant = 'app') {
            const record = {
                id,
                subject: { uri, cid: 'bafyreisubject' },
                transcript: { segments: [{ startMs: 0, endMs: 10, text: 'hi' }], text: 'hi' },
                createdAt: new Date('2026-08-01T00:00:00.000Z'),
            };
            await db.query(
                'insert into audio_transcripts (id, origin_app_id, record, created_at) values ($1, $4, $2::jsonb, $3)',
                [id, JSON.stringify(record), record.createdAt, tenant],
            );
        }

        it('batches 75 uris in one statement', async () => {
            // `= any($1)` has no item cap, so there is no chunking or fan-out.
            const uris: string[] = [];
            for (let i = 0; i < 75; i++) {
                const uri = `at://did:web:example.com/c/post${i}`;
                uris.push(uri);
                await insertTranscript(`t${String(i).padStart(12, '0')}`, uri);
            }
            const map = await deps.getTranscriptsBySubjectUris(uris.map((u) => at(u)));
            expect(map.size).toBe(75);
        });

        it('omits subjects with no transcript and dedupes the input', async () => {
            await insertTranscript('t00000000000a', 'at://did:web:example.com/c/has');
            const map = await deps.getTranscriptsBySubjectUris([
                at('at://did:web:example.com/c/has'),
                at('at://did:web:example.com/c/has'),
                at('at://did:web:example.com/c/none'),
                at(''),
            ]);
            expect(map.size).toBe(1);
            expect(map.has('at://did:web:example.com/c/has')).toBe(true);
        });

        it("never reads another tenant's transcript of the same subject (migration 0006)", async () => {
            await insertTranscript('t00000000000b', 'at://did:plc:remote/c/shared', 'other');
            const map = await deps.getTranscriptsBySubjectUris([at('at://did:plc:remote/c/shared')]);
            expect(map.size).toBe(0);
        });

        it('returns an empty map for no input without querying', async () => {
            await expect(deps.getTranscriptsBySubjectUris([])).resolves.toEqual(new Map());
        });
    });

    describe('CID stability through jsonb', () => {
        it('preserves the record CID across a write/read round trip', async () => {
            // The property db/README.md § Open questions asks for. jsonb does not
            // preserve key order (DAG-CBOR canonicalises, so that is fine) but
            // it DOES store numbers as `numeric`, which is wider than JS —
            // a coercion here would change the record and therefore its CID,
            // silently invalidating every StrongRef pointing at it.
            const record = post({
                processing: undefined,
                langs: ['en', 'fr'],
                embed: {
                    $type: 'dev.antiphony.embed.audio',
                    audio: {
                        $type: 'blob',
                        ref: { $link: 'bafkreiaudio' },
                        mimeType: 'audio/webm',
                        size: 1234567,
                    },
                    durationMs: 98765,
                    waveform: [0, 17, 100, 3, 42],
                },
            } as Partial<AudioPostRecord>);

            const before = await cidForRecord(
                JSON.parse(JSON.stringify(record)) as Record<string, unknown>,
            );
            await deps.savePost(record);
            const read = await deps.getPostById('vox-pop', record.id);
            const after = await cidForRecord(
                JSON.parse(JSON.stringify(read)) as Record<string, unknown>,
            );

            expect(after).toBe(before);
        });

        it('does not widen integers into floats', async () => {
            // The specific numeric hazard, isolated: a large integer coming
            // back as 1.234567e6 would encode differently in DAG-CBOR.
            await deps.savePost(post({ embed: {
                $type: 'dev.antiphony.embed.audio',
                audio: {
                    $type: 'blob',
                    ref: { $link: 'bafkreiaudio' },
                    mimeType: 'audio/webm',
                    size: 9007199254740991,
                },
            } } as Partial<AudioPostRecord>));
            const read = await deps.getPostById('vox-pop', 'aaaaaaaaaaaaa');
            expect(read?.embed?.audio.size).toBe(9007199254740991);
            expect(Number.isInteger(read?.embed?.audio.size)).toBe(true);
        });
    });

    describe('cross-tenant protection & processing patch', () => {
        it('does not overwrite a post from another tenant on ID collision', async () => {
            const original = post({ id: 'shared-id', originAppId: 'tenant-a', text: 'tenant A post' });
            await deps.savePost(original);

            const collision = post({ id: 'shared-id', originAppId: 'tenant-b', text: 'tenant B overwrite attempt' });
            // Rejects rather than resolving: resolving would let the service
            // report tenant B's post as created when nothing was stored.
            await expect(deps.savePost(collision)).rejects.toThrow(/belongs to another tenant/);

            const readA = await deps.getPostById('tenant-a', 'shared-id');
            expect(readA?.text).toBe('tenant A post');

            const readB = await deps.getPostById('tenant-b', 'shared-id');
            expect(readB).toBeNull();
        });

        it('ignores a cursor from another tenant when paginating', async () => {
            const foreign = post({ id: 'foreign-cursor', originAppId: 'other-app', createdAt: new Date('2026-08-05T00:00:00.000Z') });
            await deps.savePost(foreign);

            const p1 = post({ id: 'p1', originAppId: 'vox-pop', createdAt: new Date('2026-08-01T00:00:00.000Z') });
            const p2 = post({ id: 'p2', originAppId: 'vox-pop', createdAt: new Date('2026-08-02T00:00:00.000Z') });
            await deps.savePost(p1);
            await deps.savePost(p2);

            // Passing a foreign cursor should be treated as non-existent (acts as no cursor)
            const results = await deps.queryByAuthor('vox-pop', 'user-1', { cursorId: 'foreign-cursor', limit: 10 });
            expect(results.map((r) => r.id)).toEqual(['p2', 'p1']);
        });

        it('patches processing state atomically without full record overwrite', async () => {
            const record = post({ id: 'p-patch', originAppId: 'vox-pop', text: 'keep text' });
            await deps.savePost(record);

            await deps.patchProcessingState!('vox-pop', 'p-patch', { denoise: 'pending' });

            const read = await deps.getPostById('vox-pop', 'p-patch');
            expect(read?.text).toBe('keep text');
            expect(read?.processing?.denoise).toBe('pending');
            expect(read?.processing?.updatedAt).toBeDefined();
        });
    });

    describe('getRemoteParentByUri & remote-prompt replies (0.12.11)', () => {
        const CREATOR_DID = 'did:plc:creator0000000000000000';
        const PROMPT_URI = `at://${CREATOR_DID}/dev.antiphony.audio.post/3kremoteprompt1`;
        const REPLY_URI = `at://${CREATOR_DID}/dev.antiphony.audio.post/3kremotereply1`;
        const SPACE_URI = `at:space/${CREATOR_DID}/game.bardcast.space.campaign/c1/${CREATOR_DID}/dev.antiphony.audio.post/3kspace1`;

        async function insertRemote(opts: {
            originAppId?: string;
            uri: string;
            cid: string;
            rkey: string;
            repoDid?: string;
            space?: { authority: string; type: string; skey: string } | null;
            replyRootUri?: string;
            text?: string;
        }) {
            const record: Record<string, unknown> = {
                $type: 'dev.antiphony.audio.post',
                text: opts.text ?? 'remote prompt',
                createdAt: '2026-08-01T00:00:00.000Z',
                ...(opts.replyRootUri
                    ? {
                          reply: {
                              root: { uri: opts.replyRootUri, cid: 'bafyroot' },
                              parent: { uri: opts.replyRootUri, cid: 'bafyroot' },
                          },
                      }
                    : {}),
            };
            await db.query(
                `insert into remote_posts (origin_app_id, uri, cid, repo_did, collection, rkey, record, blob_cid, mime_type, size, blob_private, created_at, space, verified)
                 values ($1, $2, $3, $4, 'dev.antiphony.audio.post', $5, $6::jsonb, 'bafkreiaudio', 'audio/mpeg', 100, $7, $8, $9::jsonb, $10)`,
                [
                    opts.originAppId ?? 'vox-pop',
                    opts.uri,
                    opts.cid,
                    opts.repoDid ?? CREATOR_DID,
                    opts.rkey,
                    JSON.stringify(record),
                    Boolean(opts.space),
                    '2026-08-01T00:00:00.000Z',
                    opts.space ? JSON.stringify(opts.space) : null,
                    opts.space ? 'pushed' : 'fetched',
                ],
            );
        }

        it('reads flat prompt, remote reply, and space record metadata, and scopes by tenant', async () => {
            await insertRemote({ uri: PROMPT_URI, cid: 'bafyprompt', rkey: '3kremoteprompt1' });
            await insertRemote({
                uri: REPLY_URI,
                cid: 'bafyreply',
                rkey: '3kremotereply1',
                replyRootUri: PROMPT_URI,
            });
            await insertRemote({
                uri: SPACE_URI,
                cid: 'bafyspace',
                rkey: '3kspace1',
                space: { authority: CREATOR_DID, type: 'game.bardcast.space.campaign', skey: 'c1' },
            });

            await expect(deps.getRemoteParentByUri!('vox-pop', PROMPT_URI)).resolves.toEqual({
                uri: PROMPT_URI,
                cid: 'bafyprompt',
                repoDid: CREATOR_DID,
                kind: 'prompt',
                inSpace: false,
            });
            await expect(deps.getRemoteParentByUri!('vox-pop', REPLY_URI)).resolves.toEqual({
                uri: REPLY_URI,
                cid: 'bafyreply',
                repoDid: CREATOR_DID,
                kind: 'reply',
                inSpace: false,
            });
            await expect(deps.getRemoteParentByUri!('vox-pop', SPACE_URI)).resolves.toEqual({
                uri: SPACE_URI,
                cid: 'bafyspace',
                repoDid: CREATOR_DID,
                kind: 'prompt',
                inSpace: true,
            });
            await expect(deps.getRemoteParentByUri!('other-app', PROMPT_URI)).resolves.toBeNull();
            await expect(deps.getRemoteParentByUri!('vox-pop', `at://${CREATOR_DID}/dev.antiphony.audio.post/missing`)).resolves.toBeNull();
        });

        it('stores hosted reply-space replies to a remote prompt and serves queryByRootAuthor, queryReplies, and Turn 2', async () => {
            await insertRemote({ uri: PROMPT_URI, cid: 'bafyprompt', rkey: '3kremoteprompt1' });
            const { postgresSpaceDependencies } = await import('./space-dependencies.js');
            const { AudioPostService, buildPostUri } = await import('@antiphony/core/appview/services/audio-posts');

            const space = { type: 'audio.voxpop.space.replies', skey: '3kremoteprompt1' };
            await postgresSpaceDependencies(db).putSpace({
                originAppId: 'vox-pop',
                key: space,
                readPolicy: 'managing-app',
                writePolicy: 'managing-app',
            });

            const service = new AudioPostService(deps);
            const ref = { uri: PROMPT_URI, cid: 'bafyprompt' };
            const turn1 = await service.createPost({
                originAppId: 'vox-pop',
                authorId: 'responder-1',
                text: 'first reply',
                reply: { root: ref, parent: ref },
                rootAuthorId: 'creator-uid',
                space,
            });

            const byRootAuthor = await deps.queryByRootAuthor('vox-pop', 'creator-uid');
            expect(byRootAuthor.map((r) => r.id)).toEqual([turn1.id]);

            const threadReplies = await deps.queryReplies('vox-pop', PROMPT_URI);
            expect(threadReplies.map((r) => r.id)).toEqual([turn1.id]);

            const turn1Ref = {
                uri: buildPostUri('did:web:example.com', turn1.id, turn1.space),
                cid: turn1.cid,
            };
            const turn2 = await service.createPost({
                originAppId: 'vox-pop',
                authorId: 'creator-uid',
                text: 'follow-up',
                reply: { root: ref, parent: turn1Ref },
            });
            expect(turn2.rootAuthorId).toBe('creator-uid');
            expect(turn2.space).toEqual({ ...space, authorSegment: 'did:web:example.com' });
        });
    });
});

