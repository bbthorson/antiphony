import { describe, it, expect, vi } from 'vitest';
import { createAudioClient } from './audio';

describe('createAudioClient (Layer 1 flat audio atom)', () => {
    const baseUrl = 'https://api.antiphony.example';

    it('exposes only flat audio-atom methods without thread, hosted-post, Space, or custody methods', () => {
        const client = createAudioClient({ baseUrl, fetch: vi.fn() });
        const keys = Object.keys(client).sort();

        expect(keys).toEqual(
            [
                'describeServer',
                'getAudio',
                'getPlaybackUrl',
                'getProcessingHealth',
                'getRemotePost',
                'getRemotePosts',
                'getTenantRegistration',
                'listRemotePosts',
                'recheckRemoteSpace',
                'redriveProcessing',
                'registerPost',
                'registerTenant',
                'reprocessRemotePost',
                'unregisterPost',
                'uploadAudio',
            ].sort(),
        );

        expect('getThread' in client).toBe(false);
        expect('getRemoteThread' in client).toBe(false);
        expect('createPost' in client).toBe(false);
        expect('putSpace' in client).toBe(false);
        expect('registerDid' in client).toBe(false);
        expect('getStats' in client).toBe(false);
    });

    it('supports standalone PDS-first audio registration, read, signed playback URL, upload, and stream', async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('getAudio')) {
                return new Response(new Uint8Array([1, 2, 3]), {
                    status: 200,
                    headers: { 'content-type': 'audio/mpeg' },
                });
            }
            if (url.includes('getPlaybackUrl')) {
                return new Response(
                    JSON.stringify({ url: `${baseUrl}/api/v1/audio?url=blobs%2Fapp%2Fbafy&exp=123&sig=abc` }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            if (url.includes('uploadAudio')) {
                return new Response(
                    JSON.stringify({
                        blob: { $type: 'blob', ref: { $link: 'bafyaudio' }, mimeType: 'audio/mp4', size: 3 },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            return new Response(
                JSON.stringify({
                    uri: 'at://did:plc:user/dev.antiphony.audio.post/3kstandalone',
                    cid: 'bafyreipost',
                    kind: 'prompt',
                    authorDid: 'did:plc:user',
                    verified: 'fetched',
                    deletionCheck: 'sweep',
                    record: { text: 'voice note', createdAt: '2026-12-30T00:00:00.000Z' },
                    available: true,
                    registeredAt: '2026-12-30T00:00:00.000Z',
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            );
        });

        const signServiceAuth = vi.fn(async () => 'signed-jwt');
        const client = createAudioClient({
            baseUrl,
            signServiceAuth,
            fetch: fetchMock as unknown as typeof fetch,
        });

        const registered = await client.registerPost({
            uri: 'at://did:plc:user/dev.antiphony.audio.post/3kstandalone',
            cid: 'bafyreipost',
            processing: { transcribe: true, waveform: true },
        });
        expect(registered.kind).toBe('prompt');

        const fetched = await client.getRemotePost('at://did:plc:user/dev.antiphony.audio.post/3kstandalone');
        expect(fetched.uri).toBe('at://did:plc:user/dev.antiphony.audio.post/3kstandalone');

        const playback = await client.getPlaybackUrl('bafyaudio');
        expect(playback.url).toContain('sig=abc');

        const uploaded = await client.uploadAudio({
            bytes: new Uint8Array([1, 2, 3]),
            contentType: 'audio/mp4',
        });
        expect(uploaded.blob.ref.$link).toBe('bafyaudio');

        const streamed = await client.getAudio({ cid: 'bafyaudio', format: 'mp3' });
        expect(streamed.status).toBe(200);
        expect(streamed.headers.get('content-type')).toBe('audio/mpeg');
    });
});
