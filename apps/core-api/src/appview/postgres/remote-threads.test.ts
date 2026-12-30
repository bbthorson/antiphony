import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { RemotePostService } from '@antiphony/core/services/remote-posts';
import { RemoteThreadService } from '@antiphony/core/appview/services/remote-threads';
import { makeStorageService } from '@antiphony/core/services/storage';
import type { PublicRepoPort, RepoResult, FetchedRecord } from '@antiphony/core/ports/public-repo';
import { createTestDatabase, type TestDatabase } from '../../adapters/outbound/postgres/testing/pglite.js';
import { postgresRemotePostDependencies } from '../../adapters/outbound/postgres/remote-posts-dependencies.js';
import { r2BlobStore } from '../../adapters/outbound/r2/blob-store.js';
import { createFakeBucket, type FakeBucket } from '../../adapters/outbound/r2/testing/fake-bucket.js';
import { cidForBytes, cidForRepoRecord } from '../../lib/cid.js';
import { blobSpaceMetadata } from '../../lib/blob-space.js';
import { configureServiceIdentity } from '../../lib/testing/service-identity.js';
import { postgresRemoteThreadDependencies } from './remote-threads-dependencies.js';

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const URI = `at://${DID}/dev.antiphony.audio.post/3kremote00001`;
const TENANT = 'vox-pop';
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

describe('postgres RemoteThreadService', () => {
    let db: TestDatabase;
    let bucket: FakeBucket;
    let records: Map<string, RepoResult<FetchedRecord>>;
    let blobs: Map<string, Uint8Array>;
    let restoreIdentity: () => void;

    const storage = () => makeStorageService(r2BlobStore({ bucket, bucketName: 'test-bucket' }));
    const remoteDeps = () => postgresRemotePostDependencies(db, storage());
    const repo = (): PublicRepoPort => ({
        async getRecord(ref) {
            return (
                records.get(`at://${ref.did}/${ref.collection}/${ref.rkey}`) ?? {
                    ok: false,
                    kind: 'gone',
                    reason: 'RecordNotFound',
                }
            );
        },
        async getBlob(_did, cid) {
            const bytes = blobs.get(cid);
            return bytes ? { ok: true, value: { bytes } } : { ok: false, kind: 'gone', reason: 'BlobNotFound' };
        },
    });
    const service = () => new RemotePostService(remoteDeps(), repo());
    const threads = () => {
        const r = remoteDeps();
        return new RemoteThreadService(postgresRemoteThreadDependencies(db, r.getRemotePost));
    };

    async function audioRecord(bytes: Uint8Array, over: Record<string, unknown> = {}) {
        return {
            $type: 'dev.antiphony.audio.post',
            text: 'hello',
            embed: {
                $type: 'dev.antiphony.embed.audio',
                audio: {
                    $type: 'blob',
                    ref: { $link: await cidForBytes(bytes) },
                    mimeType: 'audio/mp4',
                    size: bytes.byteLength,
                },
                durationMs: 1200,
            },
            createdAt: '2026-11-02T10:00:00.000Z',
            ...over,
        };
    }

    async function publish(uri: string, bytes: Uint8Array, over: Record<string, unknown> = {}) {
        const value = await audioRecord(bytes, over);
        const cid = await cidForRepoRecord(value);
        records.set(uri, { ok: true, value: { cid, value } });
        blobs.set(await cidForBytes(bytes), bytes);
        return cid;
    }

    beforeAll(async () => {
        db = await createTestDatabase();
        restoreIdentity = (await configureServiceIdentity()).restore;
    });
    afterAll(async () => {
        restoreIdentity();
        await db.close();
    });
    beforeEach(async () => {
        bucket = createFakeBucket();
        records = new Map();
        blobs = new Map();
        await db.query('truncate remote_posts, deleted_remote_posts, audio_transcripts, blob_deletions');
    });

    it('pages the registered replies under a root, oldest first', async () => {
        const rootCid = await publish(URI, MP4);
        const replyUris: string[] = [];
        for (let i = 0; i < 3; i++) {
            const uri = `at://did:plc:zyxwvutsrqponmlkjihgfedc/dev.antiphony.audio.post/3kreply00000${i}`;
            const cid = await publish(uri, MP4, {
                createdAt: `2026-11-02T10:0${i}:00.000Z`,
                reply: { root: { uri: URI, cid: rootCid }, parent: { uri: URI, cid: rootCid } },
            });
            await service().register(TENANT, { uri, cid });
            replyUris.push(uri);
        }
        const first = await threads().thread(TENANT, URI, { limit: 2 });
        expect(first.replies.map((r) => r.uri)).toEqual(replyUris.slice(0, 2));
        expect(first.nextCursor).toBe(replyUris[1]);
        const second = await threads().thread(TENANT, URI, { limit: 2, cursor: first.nextCursor! });
        expect(second.replies.map((r) => r.uri)).toEqual([replyUris[2]]);
        expect(second.nextCursor).toBeNull();
    });

    it('filters thread replies by space while keeping the root and cross-space default', async () => {
        const rootCid = await publish(URI, MP4);
        await service().register(TENANT, { uri: URI, cid: rootCid });

        const group = 'did:plc:group0000000000000000000';
        const spaceA = { authority: group, type: 'game.bardcast.space.whisper', skey: 'player-a' };
        const spaceB = { authority: group, type: 'game.bardcast.space.whisper', skey: 'player-b' };
        const emptySpace = { authority: group, type: 'game.bardcast.space.whisper', skey: 'empty' };

        const registerSpacedReply = async (
            space: typeof spaceA,
            rkey: string,
            bytes: Uint8Array,
            createdAt: string,
        ) => {
            const uri = `at:space/${space.authority}/${space.type}/${space.skey}/${DID}/dev.antiphony.audio.post/${rkey}`;
            const record = await audioRecord(bytes, {
                createdAt,
                reply: { root: { uri: URI, cid: rootCid }, parent: { uri: URI, cid: rootCid } },
            });
            const cid = await cidForRepoRecord(record);
            const path = `blobs/${TENANT}/${await cidForBytes(bytes)}`;
            await storage().uploadFile(bytes, path, 'audio/mp4', { metadata: blobSpaceMetadata(space) });
            await service().register(TENANT, { uri, cid, record });
            return uri;
        };

        const flatUri = `at://did:plc:zyxwvutsrqponmlkjihgfedc/dev.antiphony.audio.post/3kflat0000001`;
        const flatCid = await publish(flatUri, MP4, {
            createdAt: '2026-11-02T10:01:00.000Z',
            reply: { root: { uri: URI, cid: rootCid }, parent: { uri: URI, cid: rootCid } },
        });
        await service().register(TENANT, { uri: flatUri, cid: flatCid });

        const a1 = await registerSpacedReply(spaceA, '3kspacea00001', new Uint8Array([...MP4, 1]), '2026-11-02T10:02:00.000Z');
        const b1 = await registerSpacedReply(spaceB, '3kspaceb00001', new Uint8Array([...MP4, 2]), '2026-11-02T10:03:00.000Z');
        const a2 = await registerSpacedReply(spaceA, '3kspacea00002', new Uint8Array([...MP4, 3]), '2026-11-02T10:04:00.000Z');

        const all = await threads().thread(TENANT, URI, { limit: 10 });
        expect(all.root?.uri).toBe(URI);
        expect(all.replies.map((r) => r.uri)).toEqual([flatUri, a1, b1, a2]);

        const onlyA = await threads().thread(TENANT, URI, { limit: 10, space: spaceA });
        expect(onlyA.root?.uri).toBe(URI);
        expect(onlyA.replies.map((r) => r.uri)).toEqual([a1, a2]);
        expect(onlyA.nextCursor).toBeNull();

        const onlyB = await threads().thread(TENANT, URI, { limit: 10, space: spaceB });
        expect(onlyB.root?.uri).toBe(URI);
        expect(onlyB.replies.map((r) => r.uri)).toEqual([b1]);

        const page1 = await threads().thread(TENANT, URI, { limit: 1, space: spaceA });
        expect(page1.root?.uri).toBe(URI);
        expect(page1.replies.map((r) => r.uri)).toEqual([a1]);
        expect(page1.nextCursor).toBe(a1);
        const page2 = await threads().thread(TENANT, URI, { limit: 1, space: spaceA, cursor: page1.nextCursor! });
        expect(page2.root).toBeNull();
        expect(page2.replies.map((r) => r.uri)).toEqual([a2]);
        expect(page2.nextCursor).toBeNull();

        const empty = await threads().thread(TENANT, URI, { limit: 10, space: emptySpace });
        expect(empty.root?.uri).toBe(URI);
        expect(empty.replies).toEqual([]);
        expect(empty.nextCursor).toBeNull();
    });
});
