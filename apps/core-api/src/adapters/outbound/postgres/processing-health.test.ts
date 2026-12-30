import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { AudioPostRecord } from 'shared/types/audio';
import type { ProcessingState } from 'shared/types/processing';
import {
    NO_PROCESSING_REQUESTED,
    ProcessingHealthService,
    STUCK_AFTER_MS,
} from '@antiphony/core/services/processing-health';
import { createTestDatabase, type TestDatabase } from './testing/pglite.js';
import { postgresAudioPostDependencies } from '../../../appview/postgres/audio-posts-dependencies.js';
import { postgresAudioProcessingDependencies } from '../../../appview/postgres/audio-processing-dependencies.js';
import { postgresProcessingHealthDependencies } from './processing-health-dependencies.js';

vi.mock('../../../lib/app-did.js', () => ({
    getAppDid: () => 'did:web:example.com',
}));

/**
 * Processing health (specs/processing-health.md) through the real service and
 * the Postgres binding, against PGlite: the stage counts and their window, what
 * counts as stuck (age, lease), the failure list with its recorded reasons,
 * tenant isolation, and the redrive's writes.
 */

const TENANT = 'vox-pop';
const NOW = new Date('2026-11-11T12:00:00.000Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

/** The health read never touches blob storage; the processing binding just needs one. */
const storage = {
    uploadFile: async () => 'r2://test/x',
    openStream: async () => null,
    stat: async () => null,
    download: async () => null,
    deleteObjects: async () => {},
    extractObjectPath: () => null,
};

let seq = 0;
const nextId = () => `p${String(++seq).padStart(12, '0')}`;

describe('processing health', () => {
    let db: TestDatabase;
    let posts: ReturnType<typeof postgresAudioPostDependencies>;

    beforeAll(async () => {
        db = await createTestDatabase();
        posts = postgresAudioPostDependencies(db, storage);
    });
    afterAll(async () => db.close());
    beforeEach(async () => {
        await db.truncate();
        seq = 0;
    });

    const service = () => {
        const processing = postgresAudioProcessingDependencies(db, storage);
        return new ProcessingHealthService(
            postgresProcessingHealthDependencies(db, { ...processing, now: () => NOW }),
        );
    };

    async function addPost(
        processing: Omit<ProcessingState, 'updatedAt'> & { updatedAt?: Date },
        over: { originAppId?: string; createdAt?: Date; reply?: boolean } = {},
    ): Promise<string> {
        const id = nextId();
        const base = {
            id,
            cid: `bafyreicid${id}`,
            originAppId: over.originAppId ?? TENANT,
            authorId: 'user-1',
            text: 'hello',
            createdAt: over.createdAt ?? ago(DAY),
            embed: {
                $type: 'dev.antiphony.embed.audio',
                audio: { $type: 'blob', ref: { $link: `bafkrei${id}` }, mimeType: 'audio/webm', size: 10 },
            },
            processing: { updatedAt: ago(DAY), ...processing },
        };
        const record = over.reply
            ? {
                  ...base,
                  kind: 'reply',
                  rootAuthorId: 'user-root',
                  reply: {
                      root: { uri: 'at://did:web:example.com/c/root', cid: 'bafyreiroot' },
                      parent: { uri: 'at://did:web:example.com/c/root', cid: 'bafyreiroot' },
                  },
              }
            : { ...base, kind: 'prompt' };
        await posts.savePost(record as AudioPostRecord);
        return id;
    }

    describe('getHealth', () => {
        it('answers zeros and empty lists for a tenant with nothing', async () => {
            const health = await service().getHealth(TENANT);
            expect(health.stages.denoise).toEqual({ pending: 0, ready: 0, failed: 0, skipped: 0 });
            expect(health.stuck).toEqual({ count: 0, items: [] });
            expect(health.failed).toEqual({ count: 0, items: [] });
            expect(health.asOf).toBe(NOW.toISOString());
            expect(health.windowStart).toBe(ago(7 * DAY).toISOString());
            expect(health.stuckAfterMinutes).toBe(STUCK_AFTER_MS / MINUTE);
        });

        it('counts each requested stage by status, inside the window only', async () => {
            await addPost({ transcribe: 'ready', denoise: 'ready' });
            await addPost({ transcribe: 'ready', denoise: 'failed', trim: 'skipped' });
            await addPost({ transcribe: 'pending' });
            await addPost({ transcribe: 'ready' }, { createdAt: ago(8 * DAY) }); // outside
            await addPost({ transcribe: 'ready' }, { originAppId: 'other' }); // another tenant

            const { stages } = await service().getHealth(TENANT);
            expect(stages.transcribe).toEqual({ pending: 1, ready: 2, failed: 0, skipped: 0 });
            expect(stages.denoise).toEqual({ pending: 0, ready: 1, failed: 1, skipped: 0 });
            expect(stages.trim).toEqual({ pending: 0, ready: 0, failed: 0, skipped: 1 });
            expect(stages.waveform).toEqual({ pending: 0, ready: 0, failed: 0, skipped: 0 });
        });

        it('calls a pending post stuck only once it has sat unchanged past the threshold, unheld', async () => {
            const stuck = await addPost({ denoise: 'pending', updatedAt: ago(STUCK_AFTER_MS + MINUTE) });
            await addPost({ denoise: 'pending', updatedAt: ago(5 * MINUTE) }); // recent: still moving
            await addPost({
                denoise: 'pending',
                updatedAt: ago(STUCK_AFTER_MS + MINUTE),
                leaseUntil: new Date(NOW.getTime() + 5 * MINUTE),
            }); // a live runner holds it
            const expired = await addPost({
                transcribe: 'pending',
                updatedAt: ago(2 * DAY),
                leaseUntil: ago(DAY),
            }); // its runner died; the lease lapsed
            await addPost({ denoise: 'ready', updatedAt: ago(2 * DAY) }); // nothing pending

            const { stuck: list } = await service().getHealth(TENANT);
            expect(list.count).toBe(2);
            expect(list.items.map((i) => i.id)).toEqual([stuck, expired]);
            expect(list.items[1]).toMatchObject({ leaseUntil: ago(DAY).toISOString(), stages: { transcribe: 'pending' } });
        });

        it('counts stuck posts of any age, not only those in the window', async () => {
            await addPost({ trim: 'pending', updatedAt: ago(30 * DAY) }, { createdAt: ago(30 * DAY) });
            const { stuck } = await service().getHealth(TENANT);
            expect(stuck.count).toBe(1);
        });

        it('lists failures with their recorded reasons, newest change first', async () => {
            const older = await addPost({
                denoise: 'failed',
                updatedAt: ago(2 * DAY),
                errors: { denoise: { message: 'audio too long', at: ago(2 * DAY) } },
            });
            const newer = await addPost(
                {
                    transcribe: 'failed',
                    trim: 'ready',
                    updatedAt: ago(DAY),
                    errors: { transcribe: { message: 'stt down', at: ago(DAY) } },
                },
                { reply: true },
            );
            await addPost({ denoise: 'failed', updatedAt: ago(DAY) }, { createdAt: ago(9 * DAY) }); // outside

            const { failed } = await service().getHealth(TENANT);
            expect(failed.count).toBe(2);
            expect(failed.items.map((i) => i.id)).toEqual([newer, older]);
            expect(failed.items[0]).toEqual({
                id: newer,
                kind: 'reply',
                createdAt: ago(DAY).toISOString(),
                updatedAt: ago(DAY).toISOString(),
                stages: { transcribe: 'failed', trim: 'ready' },
                errors: [{ stage: 'transcribe', message: 'stt down', at: ago(DAY).toISOString() }],
            });
        });

        it('reports a failure from before reasons were kept with no reasons, not as an error', async () => {
            await addPost({ waveform: 'failed' });
            const { failed } = await service().getHealth(TENANT);
            expect(failed.items[0]?.errors).toEqual([]);
        });

        it('does not show an old reason beside a stage that is being retried', async () => {
            await addPost({
                denoise: 'failed',
                transcribe: 'pending',
                errors: {
                    denoise: { message: 'provider down', at: ago(DAY) },
                    transcribe: { message: 'stt down', at: ago(2 * DAY) },
                },
            });
            const { failed } = await service().getHealth(TENANT);
            expect(failed.items[0]?.errors.map((e) => e.stage)).toEqual(['denoise']);
        });

        it('caps each list at 50 but counts every match', async () => {
            for (let i = 0; i < 52; i++) await addPost({ denoise: 'failed' });
            const { failed } = await service().getHealth(TENANT);
            expect(failed.count).toBe(52);
            expect(failed.items).toHaveLength(50);
        });
    });

    describe('redrive', () => {
        it('dispatches a stuck post without changing its state', async () => {
            const id = await addPost({ denoise: 'pending', transcribe: 'pending' });
            const outcome = await service().redrive(TENANT, id);
            expect(outcome).toEqual({ dispatch: true, stages: { denoise: 'pending', transcribe: 'pending' } });
        });

        it('leaves failed stages alone unless asked, and then has nothing to dispatch', async () => {
            const id = await addPost({ denoise: 'failed', transcribe: 'ready' });
            const outcome = await service().redrive(TENANT, id);
            expect(outcome).toEqual({ dispatch: false, stages: { denoise: 'failed', transcribe: 'ready' } });
        });

        it('returns failed stages to pending when asked, and persists it', async () => {
            const id = await addPost({ denoise: 'failed', trim: 'skipped', transcribe: 'ready' });
            const outcome = await service().redrive(TENANT, id, { retryFailed: true });
            expect(outcome).toEqual({
                dispatch: true,
                stages: { denoise: 'pending', trim: 'skipped', transcribe: 'ready' },
            });
            const stored = await posts.getPostById(TENANT, id);
            expect(stored?.processing).toMatchObject({ denoise: 'pending', trim: 'skipped' });
        });

        it('cannot reach another tenant\'s post', async () => {
            const id = await addPost({ denoise: 'pending' }, { originAppId: 'other' });
            await expect(service().redrive(TENANT, id)).rejects.toMatchObject({ status: 404 });
        });

        it('refuses a post that never requested processing', async () => {
            const id = nextId();
            await posts.savePost({
                id,
                cid: `bafyreicid${id}`,
                originAppId: TENANT,
                authorId: 'user-1',
                kind: 'prompt',
                text: 'hello',
                createdAt: ago(DAY),
            } as AudioPostRecord);
            await expect(service().redrive(TENANT, id)).rejects.toMatchObject({
                status: 400,
                code: NO_PROCESSING_REQUESTED,
            });
        });
    });
});
