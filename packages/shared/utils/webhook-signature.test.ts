import { describe, it, expect, beforeAll } from 'vitest';
import {
    extractAtprotoMultikey,
    importP256Multikey,
    verifyWebhookSignature,
} from './webhook-signature';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function encodeBase58Btc(bytes: Uint8Array): string {
    const digits = [0];
    for (const byte of bytes) {
        let carry = byte;
        for (let j = 0; j < digits.length; j++) {
            carry += digits[j] << 8;
            digits[j] = carry % 58;
            carry = (carry / 58) | 0;
        }
        while (carry > 0) {
            digits.push(carry % 58);
            carry = (carry / 58) | 0;
        }
    }
    let out = 'z';
    for (let i = 0; i < bytes.length && bytes[i] === 0; i++) out += '1';
    for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]];
    return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function multikeyFromPublicKey(publicKey: CryptoKey): Promise<string> {
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
    // Uncompressed point is 0x04 || x (32 bytes) || y (32 bytes).
    const x = raw.subarray(1, 33);
    const yParity = (raw[64] & 1) === 0 ? 0x02 : 0x03;
    const multicodec = new Uint8Array(35);
    multicodec[0] = 0x80;
    multicodec[1] = 0x24;
    multicodec[2] = yParity;
    multicodec.set(x, 3);
    return encodeBase58Btc(multicodec);
}

async function signBody(privateKey: CryptoKey, body: string | Uint8Array): Promise<string> {
    const data = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, data);
    return `es256=${bytesToBase64Url(new Uint8Array(sig))}`;
}

const BODY =
    '{"type":"stage.settled","postId":"p1","uri":"at://did:web:did.voxpop.audio/dev.antiphony.audio.post/p1","originAppId":"did:web:did.voxpop.audio","stage":"transcribe","status":"ready","occurredAt":"2026-08-19T12:00:00.000Z"}';

describe('verifyWebhookSignature (ES256)', () => {
    let keypair: CryptoKeyPair;
    let otherKeypair: CryptoKeyPair;
    let multikey: string;
    let goodHeader: string;

    beforeAll(async () => {
        keypair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        otherKeypair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        multikey = await multikeyFromPublicKey(keypair.publicKey);
        goodHeader = await signBody(keypair.privateKey, BODY);
    });

    it('accepts a valid ES256 signature with a multibase Multikey string', async () => {
        expect(await verifyWebhookSignature({ publicKey: multikey, rawBody: BODY, signatureHeader: goodHeader })).toBe(
            true,
        );
    });

    it('accepts a did:key:z... publicKey string and a pre-imported CryptoKey', async () => {
        expect(
            await verifyWebhookSignature({
                publicKey: `did:key:${multikey}`,
                rawBody: BODY,
                signatureHeader: goodHeader,
            }),
        ).toBe(true);
        const imported = await importP256Multikey(multikey);
        expect(imported).not.toBeNull();
        expect(await verifyWebhookSignature({ publicKey: imported!, rawBody: BODY, signatureHeader: goodHeader })).toBe(
            true,
        );
    });

    it('accepts Uint8Array and ArrayBuffer rawBody inputs', async () => {
        const bytes = new TextEncoder().encode(BODY);
        expect(await verifyWebhookSignature({ publicKey: multikey, rawBody: bytes, signatureHeader: goodHeader })).toBe(
            true,
        );
        expect(
            await verifyWebhookSignature({ publicKey: multikey, rawBody: bytes.buffer, signatureHeader: goodHeader }),
        ).toBe(true);
    });

    it('respects byteOffset and byteLength on a sliced Uint8Array view', async () => {
        const bytes = new TextEncoder().encode(`xx${BODY}yy`);
        const view = bytes.subarray(2, bytes.byteLength - 2);
        expect(await verifyWebhookSignature({ publicKey: multikey, rawBody: view, signatureHeader: goodHeader })).toBe(
            true,
        );
    });

    it('rejects tampered body or wrong key', async () => {
        expect(
            await verifyWebhookSignature({
                publicKey: multikey,
                rawBody: BODY.replace('voxpop', 'voxpap'),
                signatureHeader: goodHeader,
            }),
        ).toBe(false);
        const otherMultikey = await multikeyFromPublicKey(otherKeypair.publicKey);
        expect(
            await verifyWebhookSignature({
                publicKey: otherMultikey,
                rawBody: BODY,
                signatureHeader: goodHeader,
            }),
        ).toBe(false);
    });

    it.each([undefined, null, '', 'sha256=deadbeef', 'es256=not-64-bytes', 'es256=!!!'])(
        'rejects malformed signature header %j',
        async (signatureHeader) => {
            expect(await verifyWebhookSignature({ publicKey: multikey, rawBody: BODY, signatureHeader })).toBe(false);
        },
    );

    it('rejects malformed public keys cleanly', async () => {
        expect(await verifyWebhookSignature({ publicKey: '', rawBody: BODY, signatureHeader: goodHeader })).toBe(false);
        expect(await verifyWebhookSignature({ publicKey: 'zinvalid', rawBody: BODY, signatureHeader: goodHeader })).toBe(
            false,
        );
    });

    it('extracts #atproto publicKeyMultibase from a DID document', () => {
        expect(
            extractAtprotoMultikey({
                id: 'did:web:api.antiphony.dev',
                verificationMethod: [
                    { id: 'did:web:api.antiphony.dev#atproto', type: 'Multikey', publicKeyMultibase: multikey },
                ],
            }),
        ).toBe(multikey);
        expect(extractAtprotoMultikey({ verificationMethod: [] })).toBeNull();
        expect(extractAtprotoMultikey(null)).toBeNull();
    });
});
