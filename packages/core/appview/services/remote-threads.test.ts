import { describe, it, expect, vi } from 'vitest';
import type { RemotePostRow } from '../../ports/remote-posts-dependencies';
import type { RemoteSpace } from 'shared/types/remote-posts';
import { RemoteThreadService } from './remote-threads';

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const URI = `at://${DID}/dev.antiphony.audio.post/3kremote00001`;
const TENANT = 'vox-pop';
const GROUP = 'did:plc:group0000000000000000000';

const sameSpace = (a: RemoteSpace, b: RemoteSpace) =>
    a.authority === b.authority && a.type === b.type && a.skey === b.skey;

function makeRow(uri: string, over: Partial<RemotePostRow> = {}): RemotePostRow {
    const now = new Date('2026-11-02T10:00:00.000Z');
    return {
        originAppId: TENANT,
        uri,
        cid: `bafy-${uri}`,
        repoDid: DID,
        collection: 'dev.antiphony.audio.post',
        rkey: uri.slice(uri.lastIndexOf('/') + 1),
        space: null,
        verified: 'fetched',
        record: {
            $type: 'dev.antiphony.audio.post',
            text: 'hello',
            embed: {
                $type: 'dev.antiphony.embed.audio',
                audio: { $type: 'blob', ref: { $link: 'bafyblob' }, mimeType: 'audio/mp4', size: 12 },
                durationMs: 1200,
            },
            createdAt: now.toISOString(),
        },
        blob: { cid: 'bafyblob', mimeType: 'audio/mp4', size: 12 },
        blobPrivate: false,
        createdAt: now,
        registeredAt: now,
        checkedAt: now,
        goneAt: null,
        unreachableSince: null,
        ...over,
    };
}

function makeService(rows: RemotePostRow[]) {
    const listThread = vi.fn(
        async (
            originAppId: string,
            rootUri: string,
            { limit, space }: { limit: number; cursor?: string; space?: RemoteSpace },
        ) => {
            const items = rows
                .filter(
                    (row) =>
                        row.originAppId === originAppId &&
                        row.record.reply?.root.uri === rootUri &&
                        (!space || (row.space !== null && sameSpace(row.space, space))),
                )
                .slice(0, limit);
            return { items, nextCursor: null };
        },
    );
    const getRemotePost = vi.fn(
        async (originAppId: string, uri: string) =>
            rows.find((row) => row.originAppId === originAppId && row.uri === uri) ?? null,
    );
    return {
        service: new RemoteThreadService({ getRemotePost, listThread }),
        getRemotePost,
        listThread,
    };
}

describe('RemoteThreadService', () => {
    it('returns the registered replies under a root, with the root on the first page', async () => {
        const root = makeRow(URI);
        const replyUri = 'at://did:plc:zyxwvutsrqponmlkjihgfedc/dev.antiphony.audio.post/3kreply000001';
        const reply = makeRow(replyUri, {
            record: {
                ...root.record,
                reply: { root: { uri: URI, cid: root.cid }, parent: { uri: URI, cid: root.cid } },
            },
        });
        const { service } = makeService([root, reply]);

        const page = await service.thread(TENANT, URI, { limit: 50 });
        expect(page.root?.uri).toBe(URI);
        expect(page.replies.map((x) => x.uri)).toEqual([replyUri]);
        expect((await service.thread(TENANT, URI, { limit: 50, cursor: 'x' })).root).toBeNull();
    });

    it('filters thread replies to a space while keeping the root and cross-space default', async () => {
        const root = makeRow(URI);
        const flatReplyUri = 'at://did:plc:zyxwvutsrqponmlkjihgfedc/dev.antiphony.audio.post/3kreply000001';
        const replyRef = { root: { uri: URI, cid: root.cid }, parent: { uri: URI, cid: root.cid } };
        const spaceA = { authority: GROUP, type: 'game.bardcast.space.whisper', skey: 'player-a' };
        const spaceB = { authority: GROUP, type: 'game.bardcast.space.whisper', skey: 'player-b' };
        const replyA = `at:space/${GROUP}/${spaceA.type}/${spaceA.skey}/${DID}/dev.antiphony.audio.post/3kspacea00001`;
        const replyB = `at:space/${GROUP}/${spaceB.type}/${spaceB.skey}/${DID}/dev.antiphony.audio.post/3kspaceb00001`;

        const { service } = makeService([
            root,
            makeRow(flatReplyUri, { record: { ...root.record, reply: replyRef } }),
            makeRow(replyA, { space: spaceA, record: { ...root.record, reply: replyRef } }),
            makeRow(replyB, { space: spaceB, record: { ...root.record, reply: replyRef } }),
        ]);

        const all = await service.thread(TENANT, URI, { limit: 50 });
        expect(all.root?.uri).toBe(URI);
        expect(all.replies.map((x) => x.uri)).toEqual([flatReplyUri, replyA, replyB]);

        const filteredA = await service.thread(TENANT, URI, { limit: 50, space: spaceA });
        expect(filteredA.root?.uri).toBe(URI);
        expect(filteredA.replies.map((x) => x.uri)).toEqual([replyA]);
    });
});
