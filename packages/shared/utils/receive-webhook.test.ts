import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { receiveWebhook } from './receive-webhook';

const APP = 'did:web:takes.example';
const NOW = Date.parse('2027-01-02T12:00:00.000Z');
const MINUTE = 60_000;

/** A P-256 key with its `zDna…` Multikey. */
function makeKey(): { privateKey: KeyObject; multikey: string } {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const y = Buffer.from(jwk.y!, 'base64url');
    const bytes = Buffer.concat([
        Buffer.from([0x80, 0x24, y[31]! & 1 ? 3 : 2]),
        Buffer.from(jwk.x!, 'base64url'),
    ]);
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    let n = BigInt(`0x${bytes.toString('hex')}`);
    let out = '';
    for (const base = BigInt(58); n > BigInt(0); n /= base) out = alphabet[Number(n % base)] + out;
    return { privateKey, multikey: `z${out}` };
}

const EVENT = {
    type: 'stage.settled',
    uri: 'at://did:plc:abcdefghijklmnopqrstuvwx/dev.antiphony.audio.post/3kremote00001',
    originAppId: APP,
    stage: 'assess',
    status: 'ready',
    occurredAt: new Date(NOW).toISOString(),
};

describe('receiveWebhook', () => {
    let key: ReturnType<typeof makeKey>;
    let antiphonyDid: string;
    let clock: number;
    let fetchDoc: ReturnType<typeof vi.fn>;
    let served: () => Response;
    let n = 0;

    beforeEach(() => {
        key = makeKey();
        // The key cache is per DID, so a new DID is a fresh cache.
        antiphonyDid = `did:web:a${n++}.example`;
        clock = NOW;
        served = () => didDocument(key.multikey);
        fetchDoc = vi.fn(async () => served());
    });

    const didDocument = (publicKeyMultibase: string, id = antiphonyDid) =>
        Response.json({ id, verificationMethod: [{ id: `${id}#atproto`, type: 'Multikey', controller: id, publicKeyMultibase }] });
    const signature = (body: string, by = key) =>
        `es256=${sign('sha256', Buffer.from(body), { key: by.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
    const receive = (body: unknown, over: Partial<Parameters<typeof receiveWebhook>[0]> = {}, by = key) => {
        const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
        return receiveWebhook({
            rawBody,
            headers: new Headers({ 'x-antiphony-signature': signature(rawBody, by) }),
            appDid: APP,
            antiphonyDid,
            fetch: fetchDoc as unknown as typeof fetch,
            now: () => clock,
            ...over,
        });
    };

    it('returns a typed event, reading the key from the DID document once', async () => {
        expect(await receive(EVENT)).toEqual({ kind: 'event', status: 204, event: EVENT });
        expect(await receive(EVENT)).toMatchObject({ kind: 'event' });
        expect(fetchDoc).toHaveBeenCalledTimes(1);
        expect(fetchDoc.mock.calls[0]![0]).toBe(`https://${antiphonyDid.slice(8)}/.well-known/did.json`);
    });

    it('takes Node header records and byte bodies', async () => {
        const body = JSON.stringify(EVENT);
        const headers = { 'x-antiphony-signature': signature(body) };
        expect(await receive(EVENT, { headers, rawBody: new TextEncoder().encode(body) })).toMatchObject({ kind: 'event' });
    });

    it('ignores a type it does not know, and a field it does not know', async () => {
        expect(await receive({ ...EVENT, type: 'future.thing' })).toEqual({ kind: 'ignored', status: 202, type: 'future.thing' });
        expect(await receive({ ...EVENT, added: 1 })).toMatchObject({ kind: 'event' });
    });

    it('rejects an unsigned request without fetching anything', async () => {
        expect(await receive(EVENT, { headers: {} })).toEqual({ kind: 'rejected', status: 401, reason: 'bad-signature' });
        expect(fetchDoc).not.toHaveBeenCalled();
    });

    it('rejects a changed body and another key', async () => {
        const headers = { 'X-Antiphony-Signature': signature(JSON.stringify(EVENT)) };
        expect(await receive({ ...EVENT, status: 'failed' }, { headers })).toMatchObject({ reason: 'bad-signature' });
        expect(await receive(EVENT, {}, makeKey())).toMatchObject({ reason: 'bad-signature' });
    });

    it('never looks up the key the request names', async () => {
        const rawBody = JSON.stringify(EVENT);
        const attacker = makeKey();
        const headers = new Headers({
            'X-Antiphony-Signature': signature(rawBody, attacker),
            'X-Antiphony-Issuer': 'did:web:attacker.example',
        });
        expect(await receive(EVENT, { headers })).toMatchObject({ reason: 'bad-signature' });
        for (const [url] of fetchDoc.mock.calls) expect(url).not.toContain('attacker');
    });

    it.each([
        ['another app', { ...EVENT, originAppId: 'did:web:other.example' }, 403, 'wrong-app'],
        ['another app, even for an unknown type', { ...EVENT, type: 'x', originAppId: 'did:web:other.example' }, 403, 'wrong-app'],
        ['an old event', { ...EVENT, occurredAt: new Date(NOW - 31 * MINUTE).toISOString() }, 400, 'stale'],
        ['an event from the future', { ...EVENT, occurredAt: new Date(NOW + 31 * MINUTE).toISOString() }, 400, 'stale'],
        ['a known type with a bad shape', { ...EVENT, status: 'pending' }, 400, 'malformed'],
        ['a date that is not one', { ...EVENT, occurredAt: 'soon' }, 400, 'malformed'],
        ['a body that is not JSON', 'nope', 400, 'malformed'],
        ['a JSON null', 'null', 400, 'malformed'],
    ])('rejects %s', async (_label, body, status, reason) => {
        expect(await receive(body)).toEqual({ kind: 'rejected', status, reason });
    });

    it('accepts an event stamped at the start of a long sweep', async () => {
        expect(await receive({ ...EVENT, occurredAt: new Date(NOW - 15 * MINUTE).toISOString() })).toMatchObject({ kind: 'event' });
    });

    it('follows a key change at once, and refetches at most once a minute for forgeries', async () => {
        await receive(EVENT);
        clock += 2 * MINUTE;
        key = makeKey();
        expect(await receive(EVENT)).toMatchObject({ kind: 'event' });
        expect(fetchDoc).toHaveBeenCalledTimes(2);

        for (let i = 0; i < 5; i++) await receive(EVENT, {}, makeKey());
        expect(fetchDoc).toHaveBeenCalledTimes(2);
    });

    it('stops trusting a withdrawn key within the hour, but outlasts an outage', async () => {
        const old = key;
        await receive(EVENT);
        clock += 61 * MINUTE;
        const later = { ...EVENT, occurredAt: new Date(clock).toISOString() };
        served = () => new Response(null, { status: 502 });
        expect(await receive(later)).toMatchObject({ kind: 'event' });

        clock += 2 * MINUTE;
        key = makeKey();
        served = () => didDocument(key.multikey);
        expect(await receive(later, {}, old)).toMatchObject({ reason: 'bad-signature' });
    });

    it.each([
        ['an error', () => new Response(null, { status: 500 })],
        ['a document for another DID', () => didDocument(key.multikey, 'did:web:other.example')],
        ['something that is not JSON', () => new Response('<html>')],
    ])('asks for a retry when the key cannot be read: %s', async (_label, response) => {
        served = response;
        expect(await receive(EVENT)).toEqual({ kind: 'rejected', status: 503, reason: 'key-unavailable' });
        // Antiphony tries again 200 ms later, and that attempt must be able to succeed.
        served = () => didDocument(key.multikey);
        clock += 200;
        expect(await receive(EVENT)).toMatchObject({ kind: 'event' });
    });

    it('throws for a misconfigured Antiphony DID', async () => {
        await expect(receive(EVENT, { antiphonyDid: 'https://api.antiphony.dev' })).rejects.toThrow(TypeError);
    });
});
