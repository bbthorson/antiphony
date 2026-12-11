import { describe, it, expect } from 'vitest';
import { verifySignature } from '@atproto/crypto';
import { PLAYBACK_URL_TTL_SECONDS, signPlayback, verifyPlayback } from './playback-signature.js';
import { generateServiceKey } from './service-key.js';

const PATH = 'blobs/app-1/bafyreicid';
const NOW = 1_800_000_000;
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const key = await generateServiceKey();
const other = await generateServiceKey();

function b64url(bytes: Uint8Array): string {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(value: string): Uint8Array {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

/** A v1 signature, made the way the pre-v2 code made it, so the transition is tested against the real format. */
async function signV1(objectPath: string, exp: number, secret: string): Promise<string> {
    const k = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`antiphony-playback-v1\n${objectPath}\n${exp}`));
    return b64url(new Uint8Array(sig));
}

describe('v2 playback signatures (service key)', () => {
    const verify = (exp: number, sig: string, extra: Partial<Parameters<typeof verifyPlayback>[0]> = {}) =>
        verifyPlayback({
            objectPath: PATH,
            exp: String(exp),
            sig,
            publicKeys: [key.publicKeyMultibase],
            nowSeconds: NOW,
            ...extra,
        });

    it('verifies its own signature until it expires', async () => {
        const exp = NOW + PLAYBACK_URL_TTL_SECONDS;
        const sig = await signPlayback(PATH, exp, key.privateKeyHex);
        expect(sig).toMatch(/^[A-Za-z0-9_-]{86}$/);
        expect(await verify(exp, sig)).toBe(true);
        expect(await verify(exp, sig, { nowSeconds: exp + 1 })).toBe(false);
    });

    it('is valid through its expiry second, and not the second after', async () => {
        const exp = NOW + 60;
        const sig = await signPlayback(PATH, exp, key.privateKeyHex);
        expect(await verify(exp, sig, { nowSeconds: exp })).toBe(true);
        expect(await verify(exp, sig, { nowSeconds: exp + 1 })).toBe(false);
    });

    it('binds the object, the expiry and the key', async () => {
        const exp = NOW + 60;
        const sig = await signPlayback(PATH, exp, key.privateKeyHex);
        expect(await verify(exp, sig, { objectPath: 'blobs/app-2/bafyreicid' })).toBe(false);
        expect(await verify(exp, sig, { exp: String(exp + 1) })).toBe(false);
        expect(await verify(exp, sig, { publicKeys: [other.publicKeyMultibase] })).toBe(false);
        expect(await verify(exp, sig, { publicKeys: [] })).toBe(false);
    });

    it('is verifiable by atproto tooling from the published key alone', async () => {
        // What "anyone who resolves the DID can verify it" means: the
        // signature checks out with @atproto/crypto against the did:key form
        // of the public key, with its default (strict, low-S) options.
        const exp = NOW + 60;
        const sig = await signPlayback(PATH, exp, key.privateKeyHex);
        const data = new TextEncoder().encode(`antiphony-playback-v2\n${PATH}\n${exp}`);
        expect(await verifySignature(`did:key:${key.publicKeyMultibase}`, data, unb64url(sig))).toBe(true);
    });

    it('rejects the high-S twin of a valid signature', async () => {
        const exp = NOW + 60;
        const sig = unb64url(await signPlayback(PATH, exp, key.privateKeyHex));
        let s = 0n;
        for (const b of sig.subarray(32)) s = (s << 8n) | BigInt(b);
        let high = P256_ORDER - s;
        const twin = new Uint8Array(sig);
        for (let i = 63; i >= 32; i--) {
            twin[i] = Number(high & 0xffn);
            high >>= 8n;
        }
        // The twin is a valid ECDSA signature (WebCrypto would accept it); the
        // low-S rule is what turns it away.
        expect(await verify(exp, b64url(twin))).toBe(false);
    });

    it('accepts the previous key during a rotation, and only the listed keys', async () => {
        const exp = NOW + 60;
        const oldSig = await signPlayback(PATH, exp, other.privateKeyHex);
        expect(await verify(exp, oldSig)).toBe(false);
        expect(await verify(exp, oldSig, { publicKeys: [key.publicKeyMultibase, other.publicKeyMultibase] })).toBe(
            true,
        );
    });

    it('treats anything malformed or missing as unsigned', async () => {
        const base = { objectPath: PATH, publicKeys: [key.publicKeyMultibase], nowSeconds: NOW };
        expect(await verifyPlayback({ ...base, exp: undefined, sig: undefined })).toBe(false);
        expect(await verifyPlayback({ ...base, exp: '1e12', sig: 'abc' })).toBe(false);
        expect(await verifyPlayback({ ...base, exp: String(NOW + 60), sig: 'not base64!' })).toBe(false);
        expect(await verifyPlayback({ ...base, exp: String(NOW + 60), sig: b64url(new Uint8Array(64)) })).toBe(false);
        expect(await verifyPlayback({ ...base, exp: String(NOW + 60), sig: b64url(new Uint8Array(50)) })).toBe(false);
        const sig = await signPlayback(PATH, NOW + 60, key.privateKeyHex);
        expect(await verifyPlayback({ ...base, exp: String(NOW + 60), sig, publicKeys: ['znot-a-key'] })).toBe(false);
    });
});

describe('v1 playback signatures (legacy HMAC, verified only)', () => {
    const SECRET = 'test-playback-secret-0123456789abcdef';

    it('verifies an outstanding v1 URL while the secret is set', async () => {
        const exp = NOW + 60;
        const sig = await signV1(PATH, exp, SECRET);
        const input = { objectPath: PATH, exp: String(exp), sig, publicKeys: [key.publicKeyMultibase], nowSeconds: NOW };
        expect(await verifyPlayback({ ...input, legacySecret: SECRET })).toBe(true);
        expect(await verifyPlayback(input)).toBe(false);
        expect(await verifyPlayback({ ...input, legacySecret: `${SECRET}x` })).toBe(false);
        expect(await verifyPlayback({ ...input, legacySecret: SECRET, nowSeconds: exp + 1 })).toBe(false);
    });
});
