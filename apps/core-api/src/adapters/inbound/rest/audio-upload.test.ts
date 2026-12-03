import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Tests for `POST /api/v1/audio/upload`.
 *
 * Auth-gated. Multipart upload → content CID → uploadFile at
 * the CID-derived path → returns `{ blob }` (the canonical AT Protocol blob
 * ref). Validates mime type allowlist and size cap.
 */

const uploadFile = vi.fn();
const stat = vi.fn();
const getSpace = vi.fn();
const getTenantDid = vi.fn();
vi.mock('../../../composition.js', () => ({
    servicesFor: () => ({
        storage: { uploadFile, stat },
        spaceService: { getSpace },
        didRegistryService: { get: getTenantDid },
    // The rate-limit middleware resolves its store from here. Under limit on every hit:
    // these suites assert route behaviour, not rate-limit policy (that is
    // middleware/rate-limit.test.ts).
    rateLimitStore: { hit: async () => 'under' as const },
    }),
}));

// The uploader authenticates as the application `antiphony` (the default
// tenancy — these tests assert the `blobs/antiphony/...` storage path) via a
// service token, asserting an acting actor with X-Antiphony-Acting-Actor.
const SERVICE_TOKEN = 'svc-tok-abcdefghijklmnopqrstuvwxyz012345';
process.env.LOG_LEVEL = 'silent';
process.env.ANTIPHONY_APP_TOKENS = `antiphony:${SERVICE_TOKEN}`;

const { app } = await import('../../../app.js');
// Every gated route now proves its tenant's app-DID custody in the auth
// middleware — the Workers replacement for the boot gate. Seed the snapshot
// so these cases keep testing their own subject rather than a missing pin.
const { seedValidatedPins } = await import('../../../lib/testing/seed-pins.js');
await seedValidatedPins({ 'antiphony': 'did:web:antiphony.example' });


const AUTH = {
    authorization: `Bearer ${SERVICE_TOKEN}`,
    'x-antiphony-acting-actor': 'uploader',
};

function makeFormData(file: File | null): FormData {
    const fd = new FormData();
    if (file) fd.append('file', file);
    return fd;
}

describe('POST /api/v1/audio/upload', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it('401s without Authorization', async () => {
        const res = await app().request('/api/v1/audio/upload', {
            method: 'POST',
            body: makeFormData(new File([new Uint8Array(10)], 'a.m4a', { type: 'audio/m4a' })),
        });
        expect(res.status).toBe(401);
    });

    it('400s when no "file" field is present', async () => {
        const res = await app().request('/api/v1/audio/upload', {
            method: 'POST',
            headers: AUTH,
            body: makeFormData(null),
        });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error.message).toContain('Missing "file"');
    });

    it('400s when mime type is not in the allowlist', async () => {
        const res = await app().request('/api/v1/audio/upload', {
            method: 'POST',
            headers: AUTH,
            body: makeFormData(
                new File([new Uint8Array(10)], 'evil.exe', { type: 'application/octet-stream' }),
            ),
        });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error.message).toContain('Unsupported audio type');
    });

    it('400s when file exceeds 25MB', async () => {
        // 26 MB of zeros — over the 25 MB cap.
        const big = new Uint8Array(26 * 1024 * 1024);

        const res = await app().request('/api/v1/audio/upload', {
            method: 'POST',
            headers: AUTH,
            body: makeFormData(new File([big], 'big.m4a', { type: 'audio/m4a' })),
        });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error.message).toContain('too large');
    });

    it('stores at the CID-derived tenancy path and returns the canonical blob ref', async () => {
        vi.mocked(uploadFile).mockResolvedValue('https://cdn/example');

        const bytes = new Uint8Array(100);
        const res = await app().request('/api/v1/audio/upload', {
            method: 'POST',
            headers: AUTH,
            body: makeFormData(new File([bytes], 'clip.m4a', { type: 'audio/m4a' })),
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
        const blob = body.data.blob;
        // Canonical AT Protocol blob-ref shape with a real CIDv1 (raw+sha256
        // CIDs base32-encode with the 'bafkrei' prefix).
        expect(blob.$type).toBe('blob');
        expect(blob.ref.$link).toMatch(/^bafkrei[a-z2-7]+$/);
        expect(blob.mimeType).toBe('audio/m4a');
        expect(blob.size).toBe(100);

        expect(vi.mocked(uploadFile)).toHaveBeenCalledTimes(1);
        const [bufferArg, pathArg, mimeArg] = vi.mocked(uploadFile).mock.calls[0];
        expect(Buffer.isBuffer(bufferArg)).toBe(true);
        // Path is derived from tenancy + CID, never stored on the record.
        expect(pathArg).toBe(`blobs/antiphony/${blob.ref.$link}`);
        expect(mimeArg).toBe('audio/m4a');
    });

    it('returns the same CID for identical bytes (content addressing)', async () => {
        vi.mocked(uploadFile).mockResolvedValue('https://cdn/example');

        async function upload(): Promise<string> {
            const res = await app().request('/api/v1/audio/upload', {
                method: 'POST',
                headers: AUTH,
                body: makeFormData(new File([new Uint8Array([1, 2, 3])], 'a.m4a', { type: 'audio/m4a' })),
            });
            const body = await res.json();
            return body.data.blob.ref.$link;
        }

        expect(await upload()).toBe(await upload());
    });

    describe('into a space', () => {
        const SPACE = { type: 'game.bardcast.space.campaign', skey: 'thornwood' };
        function spaced(fields: Record<string, string>, bytes = new Uint8Array([7, 7, 7])): FormData {
            const fd = makeFormData(new File([bytes], 'a.m4a', { type: 'audio/m4a' }));
            for (const [k, v] of Object.entries(fields)) fd.append(k, v);
            return fd;
        }
        const post = (body: FormData) =>
            app().request('/api/v1/audio/upload', { method: 'POST', headers: AUTH, body });

        it('stores the space on the object and says so', async () => {
            getSpace.mockResolvedValue({});
            stat.mockResolvedValue(null);

            const res = await post(spaced({ spaceType: SPACE.type, skey: SPACE.skey }));

            expect(res.status).toBe(200);
            expect((await res.json()).data.space).toEqual(SPACE);
            expect(getSpace).toHaveBeenCalledWith('antiphony', SPACE);
            expect(uploadFile.mock.calls[0][3]).toEqual({
                ifNotExists: true,
                metadata: { 'antiphony-space': 'game.bardcast.space.campaign/thornwood' },
            });
        });

        it("records a space's authority when it isn't the app DID, and drops the app DID's", async () => {
            const TABLE = 'did:plc:abcdefghijklmnopqrstuvwx';
            getSpace.mockResolvedValue({});
            stat.mockResolvedValue(null);

            const res = await post(spaced({ spaceType: SPACE.type, skey: SPACE.skey, spaceAuthority: TABLE }));
            expect(res.status).toBe(200);
            expect((await res.json()).data.space).toEqual({ ...SPACE, authority: TABLE });
            expect(getSpace).toHaveBeenCalledWith('antiphony', { ...SPACE, authority: TABLE });
            expect(uploadFile.mock.calls[0][3]).toEqual({
                ifNotExists: true,
                metadata: { 'antiphony-space': 'game.bardcast.space.campaign/thornwood', 'antiphony-space-authority': TABLE },
            });

            uploadFile.mockClear();
            await post(spaced({ spaceType: SPACE.type, skey: SPACE.skey, spaceAuthority: 'did:web:antiphony.example' }, new Uint8Array([8])));
            expect(uploadFile.mock.calls[0][3]).toEqual({
                ifNotExists: true,
                metadata: { 'antiphony-space': 'game.bardcast.space.campaign/thornwood' },
            });
        });

        it('400s an authority that is not a DID, or one with no space', async () => {
            expect((await post(spaced({ spaceType: SPACE.type, skey: SPACE.skey, spaceAuthority: 'nope' }))).status).toBe(400);
            expect((await post(spaced({ spaceAuthority: 'did:plc:abcdefghijklmnopqrstuvwx' }))).status).toBe(400);
            expect(getSpace).not.toHaveBeenCalled();
        });

        it('never rewrites bytes already stored, so a public blob stays public', async () => {
            getSpace.mockResolvedValue({});
            stat.mockResolvedValue({ size: 3 });

            const res = await post(spaced({ spaceType: SPACE.type, skey: SPACE.skey }));

            expect(res.status).toBe(200);
            expect((await res.json()).data.space).toBeUndefined();
            expect(uploadFile).not.toHaveBeenCalled();
        });

        it('and a private blob stays private, even uploaded flat', async () => {
            stat.mockResolvedValue({ metadata: { 'antiphony-space': 'game.bardcast.space.campaign/thornwood' } });

            const res = await post(spaced({}));

            expect((await res.json()).data.space).toEqual(SPACE);
            expect(uploadFile).not.toHaveBeenCalled();
        });

        it('400s half a space', async () => {
            const res = await post(spaced({ spaceType: SPACE.type }));
            expect(res.status).toBe(400);
            expect(getSpace).not.toHaveBeenCalled();
        });

        it("404s a space the tenant doesn't have, storing nothing", async () => {
            const { NotFoundError } = await import('shared/errors');
            getSpace.mockRejectedValue(new NotFoundError('Space not found'));

            const res = await post(spaced({ spaceType: SPACE.type, skey: SPACE.skey }));

            expect(res.status).toBe(404);
            expect(uploadFile).not.toHaveBeenCalled();
        });
    });

    describe('for a space held elsewhere (remoteSpace)', () => {
        const GROUP = 'did:plc:group0000000000000000000';
        const REMOTE = `at:space/${GROUP}/game.bardcast.space.campaign/thornwood`;
        function remote(remoteSpace: string, extra: Record<string, string> = {}): FormData {
            const fd = makeFormData(new File([new Uint8Array([9, 9])], 'a.m4a', { type: 'audio/m4a' }));
            fd.append('remoteSpace', remoteSpace);
            for (const [k, v] of Object.entries(extra)) fd.append(k, v);
            return fd;
        }
        const post = (body: FormData) =>
            app().request('/api/v1/audio/upload', { method: 'POST', headers: AUTH, body });

        it('marks the blob private for that space and its authority, with no Antiphony space', async () => {
            const { NotFoundError } = await import('shared/errors');
            getTenantDid.mockRejectedValue(new NotFoundError('DID not registered'));
            stat.mockResolvedValue(null);

            const res = await post(remote(REMOTE));

            expect(res.status).toBe(200);
            expect((await res.json()).data.space).toEqual({
                type: 'game.bardcast.space.campaign',
                skey: 'thornwood',
                authority: GROUP,
            });
            expect(getSpace).not.toHaveBeenCalled();
            expect(uploadFile.mock.calls[0][3]).toEqual({
                ifNotExists: true,
                metadata: { 'antiphony-space': 'game.bardcast.space.campaign/thornwood', 'antiphony-space-authority': GROUP },
            });
        });

        it('keeps the first upload: bytes already public stay public', async () => {
            const { NotFoundError } = await import('shared/errors');
            getTenantDid.mockRejectedValue(new NotFoundError('DID not registered'));
            stat.mockResolvedValue({ size: 2 });

            const res = await post(remote(REMOTE));
            expect((await res.json()).data.space).toBeUndefined();
            expect(uploadFile).not.toHaveBeenCalled();
        });

        it('400s a malformed URI, or one beside the hosted space fields', async () => {
            expect((await post(remote('at:space/did:plc:x/campaign'))).status).toBe(400);
            expect((await post(remote('at:space/not-a-did/game.bardcast.space.campaign/thornwood'))).status).toBe(400);
            expect((await post(remote(REMOTE, { spaceType: 'game.bardcast.space.campaign', skey: 'x' }))).status).toBe(400);
            expect(uploadFile).not.toHaveBeenCalled();
        });

        it('400s a space under a DID hosted here: the app DID, or one the tenant registered', async () => {
            expect((await post(remote('at:space/did:web:antiphony.example/game.bardcast.space.campaign/t'))).status).toBe(400);
            getTenantDid.mockResolvedValue({ did: GROUP });
            expect((await post(remote(REMOTE))).status).toBe(400);
            expect(uploadFile).not.toHaveBeenCalled();
        });
    });
});
