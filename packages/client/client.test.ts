import { describe, it, expect, vi } from 'vitest';
import { createAntiphonyClient, AntiphonyClientError } from './client';

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
    });
}

describe('createAntiphonyClient', () => {
    it('wires ATProto service-auth JWT in Authorization Bearer, acting actor, actor DID, and requestId headers', async () => {
        const fetchMock = vi.fn().mockResolvedValue(jsonRes({ uri: 'at://x/y/1', cid: 'bafy1' }));
        const signer = vi.fn().mockResolvedValue('signed.jwt.token');
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev/',
            defaultActor: 'user-1',
            defaultActorDid: 'did:plc:user1',
            signServiceAuth: signer,
            fetch: fetchMock,
        });

        const res = await client.createPost(
            { text: 'hello' },
            { idempotencyKey: 'idem-1', requestId: 'req-9' },
        );

        expect(res).toEqual({ uri: 'at://x/y/1', cid: 'bafy1' });
        expect(signer).toHaveBeenCalledWith({ kind: 'xrpc', lxm: 'dev.antiphony.audio.createPost' });
        expect(fetchMock).toHaveBeenCalledWith(
            'https://api.antiphony.dev/xrpc/dev.antiphony.audio.createPost',
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({
                    authorization: 'Bearer signed.jwt.token',
                    'x-antiphony-acting-actor': 'user-1',
                    'x-antiphony-acting-actor-did': 'did:plc:user1',
                    'idempotency-key': 'idem-1',
                    'x-request-id': 'req-9',
                    'content-type': 'application/json',
                }),
                body: JSON.stringify({ text: 'hello' }),
            }),
        );
    });

    it('serializes query parameters including repeated uris array on getRemotePosts', async () => {
        const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonRes({ posts: [] })));
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            signServiceAuth: async () => 'jwt',
            fetch: fetchMock,
        });

        await client.getRemotePosts(['at://did:plc:a/c/1', 'at://did:plc:b/c/2']);
        const calledUrl = new URL(fetchMock.mock.calls[0][0] as string);
        expect(calledUrl.pathname).toBe('/xrpc/dev.antiphony.audio.getRemotePosts');
        expect(calledUrl.searchParams.getAll('uris')).toEqual(['at://did:plc:a/c/1', 'at://did:plc:b/c/2']);

        await client.listPosts(
            { limit: 10, kind: 'prompt', cursor: 'c1', excludeSpaceType: 'audio.voxpop.space.private' },
            { actor: 'u1' },
        );
        const listUrl = new URL(fetchMock.mock.calls[1][0] as string);
        expect(listUrl.pathname).toBe('/xrpc/dev.antiphony.audio.listPosts');
        expect(listUrl.searchParams.get('limit')).toBe('10');
        expect(listUrl.searchParams.get('kind')).toBe('prompt');
        expect(listUrl.searchParams.get('cursor')).toBe('c1');
        expect(listUrl.searchParams.get('excludeSpaceType')).toBe('audio.voxpop.space.private');

        await client.getRemoteThread({
            root: 'at://did:plc:a/dev.antiphony.audio.post/1',
            space: 'at:space/did:plc:a/game.bardcast.space.whisper/p1',
            limit: 20,
            cursor: 'c2',
        });
        const threadUrl = new URL(fetchMock.mock.calls[2][0] as string);
        expect(threadUrl.pathname).toBe('/xrpc/dev.antiphony.audio.getRemoteThread');
        expect(threadUrl.searchParams.get('root')).toBe('at://did:plc:a/dev.antiphony.audio.post/1');
        expect(threadUrl.searchParams.get('space')).toBe('at:space/did:plc:a/game.bardcast.space.whisper/p1');
        expect(threadUrl.searchParams.get('limit')).toBe('20');
        expect(threadUrl.searchParams.get('cursor')).toBe('c2');

        await client.getRemoteThread({ root: 'at://did:plc:a/dev.antiphony.audio.post/1' });
        const bareThreadUrl = new URL(fetchMock.mock.calls[3][0] as string);
        expect(bareThreadUrl.pathname).toBe('/xrpc/dev.antiphony.audio.getRemoteThread');
        expect(bareThreadUrl.searchParams.has('space')).toBe(false);
    });

    it('serializes parentUri or id on getThread and sends rootAuthorId on createPost', async () => {
        const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonRes({ replies: [] })));
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            signServiceAuth: async () => 'jwt',
            fetch: fetchMock,
        });

        await client.getThread({
            parentUri: 'at://did:plc:creator/dev.antiphony.audio.post/3kprompt1',
            limit: 15,
            cursor: 'r1',
        });
        const byUri = new URL(fetchMock.mock.calls[0][0] as string);
        expect(byUri.pathname).toBe('/xrpc/dev.antiphony.audio.getThread');
        expect(byUri.searchParams.get('parentUri')).toBe('at://did:plc:creator/dev.antiphony.audio.post/3kprompt1');
        expect(byUri.searchParams.has('id')).toBe(false);
        expect(byUri.searchParams.get('limit')).toBe('15');
        expect(byUri.searchParams.get('cursor')).toBe('r1');

        await client.getThread({ id: '3kprompt1' });
        const byId = new URL(fetchMock.mock.calls[1][0] as string);
        expect(byId.pathname).toBe('/xrpc/dev.antiphony.audio.getThread');
        expect(byId.searchParams.get('id')).toBe('3kprompt1');
        expect(byId.searchParams.has('parentUri')).toBe(false);

        const ref = { uri: 'at://did:plc:creator/dev.antiphony.audio.post/3kprompt1', cid: 'bafyremote1' };
        await client.createPost({ text: 'reply', reply: { root: ref, parent: ref }, rootAuthorId: 'creator-uid' });
        const [, init] = fetchMock.mock.calls[2] as [string, RequestInit];
        expect(JSON.parse(init.body as string)).toMatchObject({
            text: 'reply',
            reply: { root: ref, parent: ref },
            rootAuthorId: 'creator-uid',
        });
    });

    it('serializes a repeated ids array and the acting actor on getPosts', async () => {
        const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonRes({ posts: [] })));
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            signServiceAuth: async () => 'jwt',
            fetch: fetchMock,
        });

        const out = await client.getPosts(['p2', 'p1'], { actor: 'u1' });
        expect(out).toEqual({ posts: [] });
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const calledUrl = new URL(url);
        expect(calledUrl.pathname).toBe('/xrpc/dev.antiphony.audio.getPosts');
        expect(calledUrl.searchParams.getAll('ids')).toEqual(['p2', 'p1']);
        expect(new Headers(init.headers).get('x-antiphony-acting-actor')).toBe('u1');
    });

    it('uploads raw audio bytes with optional space query params and Idempotency-Key', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            jsonRes({
                blob: { $type: 'blob', ref: { $link: 'bafy1' }, mimeType: 'audio/webm', size: 3 },
                space: { type: 'game.bardcast.space.campaign', skey: 'c1' },
            }),
        );
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            signServiceAuth: async () => 'jwt',
            fetch: fetchMock,
        });

        const out = await client.uploadAudio(
            {
                bytes: new Uint8Array([1, 2, 3]),
                contentType: 'audio/webm',
                spaceType: 'game.bardcast.space.campaign',
                skey: 'c1',
            },
            { actor: 'u1', idempotencyKey: 'up-1' },
        );

        expect(out.blob.ref.$link).toBe('bafy1');
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const parsed = new URL(url);
        expect(parsed.pathname).toBe('/xrpc/dev.antiphony.audio.uploadAudio');
        expect(parsed.searchParams.get('spaceType')).toBe('game.bardcast.space.campaign');
        expect(parsed.searchParams.get('skey')).toBe('c1');
        expect((init.headers as Record<string, string>)['content-type']).toBe('audio/webm');
        expect((init.headers as Record<string, string>)['idempotency-key']).toBe('up-1');
    });

    it('reads audio bytes with service auth, passing a range, and throws on an XRPC error', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { status: 206 }))
            .mockResolvedValueOnce(jsonRes({ error: 'RecordNotFound', message: 'No audio for cid: bafy2' }, 404));
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            signServiceAuth: async () => 'jwt',
            fetch: fetchMock,
        });

        const res = await client.getAudio({ cid: 'bafy1', format: 'mp3', range: 'bytes=0-1' }, { actor: 'u1' });

        expect(res.status).toBe(206);
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const parsed = new URL(url);
        expect(parsed.pathname).toBe('/xrpc/dev.antiphony.audio.getAudio');
        expect(parsed.searchParams.get('cid')).toBe('bafy1');
        expect(parsed.searchParams.get('format')).toBe('mp3');
        const headers = init.headers as Record<string, string>;
        expect(headers['authorization']).toBe('Bearer jwt');
        expect(headers['range']).toBe('bytes=0-1');

        await expect(client.getAudio({ cid: 'bafy2' })).rejects.toMatchObject({ status: 404, code: 'RecordNotFound' });
    });

    it('supports public calls without a signer (describeServer, getPost)', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            jsonRes({ service: 'antiphony-core-api', version: '0.10.9', status: 'ok' }),
        );
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            fetch: fetchMock,
        });

        const info = await client.describeServer();
        expect(info.status).toBe('ok');
        const init = fetchMock.mock.calls[0][1] as RequestInit;
        expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    });

    it('throws AntiphonyClientError with XRPC error symbol, status, message, and X-Request-ID', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            jsonRes(
                { error: 'PostDeleted', message: 'Post deleted: p1' },
                410,
                { 'x-request-id': 'req-410' },
            ),
        );
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            signServiceAuth: async () => 'jwt',
            fetch: fetchMock,
        });

        await expect(client.getPost('p1')).rejects.toSatisfy((err: unknown) => {
            expect(err).toBeInstanceOf(AntiphonyClientError);
            const e = err as AntiphonyClientError;
            expect(e.status).toBe(410);
            expect(e.code).toBe('PostDeleted');
            expect(e.message).toBe('Post deleted: p1');
            expect(e.requestId).toBe('req-410');
            return true;
        });
    });

    it('covers registerTenant, getTenantRegistration, deletePost, eraseAuthor, getStats, and remote-post procedures', async () => {
        const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonRes({ ok: true })));
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            signServiceAuth: async () => 'jwt',
            fetch: fetchMock,
        });

        await client.registerTenant({ displayName: 'VoxPop', webhookUrl: 'https://api.voxpop.audio/hooks' });
        await client.getTenantRegistration();
        await client.deletePost({ id: 'p1', replies: 'delete' });
        await client.eraseAuthor({ authorId: 'u1', replies: 'keep', limit: 50 });
        await client.getStats();
        await client.registerPost({ uri: 'at://did:plc:a/dev.antiphony.audio.post/1', cid: 'bafy1' });
        await client.unregisterPost({ uri: 'at://did:plc:a/dev.antiphony.audio.post/1' });

        const paths = fetchMock.mock.calls.map((c) => new URL(c[0] as string).pathname);
        expect(paths).toEqual([
            '/xrpc/dev.antiphony.tenant.register',
            '/xrpc/dev.antiphony.tenant.getRegistration',
            '/xrpc/dev.antiphony.audio.deletePost',
            '/xrpc/dev.antiphony.audio.eraseAuthor',
            '/xrpc/dev.antiphony.tenant.getStats',
            '/xrpc/dev.antiphony.audio.registerPost',
            '/xrpc/dev.antiphony.audio.unregisterPost',
        ]);
    });

    it('covers getProcessingHealth (a GET) and redriveProcessing (a POST with its input)', async () => {
        const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonRes({ ok: true })));
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            signServiceAuth: async () => 'jwt',
            fetch: fetchMock,
        });

        await client.getProcessingHealth();
        await client.redriveProcessing({ id: 'p1', retryFailed: true });

        const [healthCall, redriveCall] = fetchMock.mock.calls;
        expect(new URL(healthCall![0] as string).pathname).toBe('/xrpc/dev.antiphony.tenant.getProcessingHealth');
        expect((healthCall![1] as RequestInit).method).toBe('GET');
        expect(new URL(redriveCall![0] as string).pathname).toBe('/xrpc/dev.antiphony.tenant.redriveProcessing');
        expect((redriveCall![1] as RequestInit).method).toBe('POST');
        expect(JSON.parse((redriveCall![1] as RequestInit).body as string)).toEqual({ id: 'p1', retryFailed: true });
    });

    it('covers getSpace, putSpace, and deleteSpace', async () => {
        const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonRes({ deleted: true })));
        const client = createAntiphonyClient({
            baseUrl: 'https://api.antiphony.dev',
            signServiceAuth: async () => 'jwt',
            fetch: fetchMock,
        });

        await client.getSpace({ type: 'audio.voxpop.space.replies', skey: 'p1' });
        await client.putSpace({
            type: 'audio.voxpop.space.replies',
            skey: 'p1',
            readPolicy: 'managing-app',
            writePolicy: 'managing-app',
        });
        await client.deleteSpace({ type: 'audio.voxpop.space.replies', skey: 'p1' });

        const urls = fetchMock.mock.calls.map((c) => new URL(c[0] as string));
        expect(urls.map((u) => u.pathname)).toEqual([
            '/xrpc/dev.antiphony.space.getSpace',
            '/xrpc/dev.antiphony.space.putSpace',
            '/xrpc/dev.antiphony.space.deleteSpace',
        ]);
        expect(urls[0].searchParams.get('type')).toBe('audio.voxpop.space.replies');
        expect(urls[0].searchParams.get('skey')).toBe('p1');
    });
});
