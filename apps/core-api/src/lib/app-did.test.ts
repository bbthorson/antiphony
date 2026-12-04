import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    custodyService,
    didPlcToUrl,
    didWebToUrl,
    ensureDidCustody,
    getAppDid,
    resetDidCustodyCache,
    revalidateRegisteredDids,
    validateAppDid,
} from './app-did.js';

const SPACE_HOST_DOC = (id: string, endpoint = 'https://api.antiphony.dev') => ({
    id,
    service: [{ id: '#atproto_space_host', serviceEndpoint: endpoint }],
});

describe('getAppDid', () => {
    it('returns the tenant DID directly when valid', () => {
        expect(getAppDid('did:web:did.voxpop.audio')).toBe('did:web:did.voxpop.audio');
        expect(getAppDid('did:plc:ewvi7nxzyoun6zhxrhs64oiz')).toBe('did:plc:ewvi7nxzyoun6zhxrhs64oiz');
    });

    it('throws when the tenant identifier is not a valid DID', () => {
        expect(() => getAppDid('voxpop')).toThrow(/not a valid DID/);
        expect(() => getAppDid('')).toThrow(/not a valid DID/);
    });
});

describe('didWebToUrl / didPlcToUrl', () => {
    it('maps did:web and did:plc to document URLs and rejects malformed DIDs', () => {
        expect(didWebToUrl('did:web:did.voxpop.audio')).toBe('https://did.voxpop.audio/.well-known/did.json');
        expect(didWebToUrl('did:web:example.com:apps:vox')).toBe('https://example.com/apps/vox/did.json');
        expect(didWebToUrl('did:web:evil.com%2F..')).toBeNull();
        expect(didPlcToUrl('did:plc:ewvi7nxzyoun6zhxrhs64oiz')).toBe(
            'https://plc.directory/did:plc:ewvi7nxzyoun6zhxrhs64oiz',
        );
        expect(didPlcToUrl('did:plc:too-short')).toBeNull();
    });
});

describe('custodyService & validateAppDid', () => {
    it('accepts #atproto_space_host and rejects legacy #atproto_pds', () => {
        expect(custodyService(SPACE_HOST_DOC('did:web:a.example'))).toEqual({
            endpoint: 'https://api.antiphony.dev',
            kind: 'space-host',
        });
        expect(
            custodyService({
                id: 'did:web:a.example',
                service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://api.antiphony.dev' }],
            }),
        ).toBeNull();
    });

    it('validates a did:web pointing at expectedPdsHost and rejects mismatches', async () => {
        const okFetch = vi.fn(async () => ({
            ok: true,
            json: async () => SPACE_HOST_DOC('did:web:group.example'),
        })) as unknown as typeof fetch;

        const ok = await validateAppDid('did:web:group.example', {
            expectedPdsHost: 'api.antiphony.dev',
            fetchImpl: okFetch,
        });
        expect(ok.ok).toBe(true);

        const wrongHost = await validateAppDid('did:web:group.example', {
            expectedPdsHost: 'other.example',
            fetchImpl: okFetch,
        });
        expect(wrongHost).toMatchObject({ ok: false, kind: 'disproof' });
    });
});

describe('ensureDidCustody & revalidateRegisteredDids', () => {
    beforeEach(() => {
        resetDidCustodyCache();
    });

    it('caches custody proofs and evicts on disproof', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce({ ok: true, json: async () => SPACE_HOST_DOC('did:web:g1.example') })
            .mockResolvedValueOnce({ ok: false, status: 410 });

        await ensureDidCustody('did:web:g1.example', {
            expectedPdsHost: 'api.antiphony.dev',
            fetchImpl: fetchMock as unknown as typeof fetch,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Warm cache hit — no extra fetch.
        await ensureDidCustody('did:web:g1.example', {
            expectedPdsHost: 'api.antiphony.dev',
            fetchImpl: fetchMock as unknown as typeof fetch,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Revalidation sees 410 disproof and reports failure.
        const failures = await revalidateRegisteredDids(
            [{ did: 'did:web:g1.example', originAppId: 'did:web:did.voxpop.audio' }],
            { expectedPdsHost: 'api.antiphony.dev', fetchImpl: fetchMock as unknown as typeof fetch },
        );
        expect(failures).toHaveLength(1);
        expect(failures[0].kind).toBe('disproof');
    });
});
