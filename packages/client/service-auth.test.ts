import { describe, it, expect } from 'vitest';
import {
    signServiceAuth,
    createServiceAuthSigner,
    importPrivateKeyJwk,
    importPrivateKeyPkcs8,
} from './service-auth';

function decodeSegment(seg: string): unknown {
    const padded = seg.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (seg.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

function base64UrlToBytes(seg: string): Uint8Array<ArrayBuffer> {
    const padded = seg.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (seg.length % 4)) % 4);
    const buf = Buffer.from(padded, 'base64');
    const out = new Uint8Array(buf.length);
    out.set(buf);
    return out;
}

describe('signServiceAuth & createServiceAuthSigner', () => {
    it('signs a valid ES256 XRPC JWT verifiable with the matching P-256 public key', async () => {
        const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
            'sign',
            'verify',
        ]);

        const token = await signServiceAuth({
            iss: 'did:web:did.voxpop.audio',
            aud: 'did:web:api.antiphony.dev',
            kid: '#atproto',
            privateKey: pair.privateKey,
            operation: { kind: 'xrpc', lxm: 'dev.antiphony.audio.createPost' },
            lifetimeSec: 60,
            nowSec: 1_760_000_000,
        });

        const [headerB64, payloadB64, sigB64] = token.split('.');
        expect(decodeSegment(headerB64)).toEqual({ typ: 'JWT', alg: 'ES256', kid: 'atproto' });
        expect(decodeSegment(payloadB64)).toEqual({
            iss: 'did:web:did.voxpop.audio',
            aud: 'did:web:api.antiphony.dev',
            iat: 1_760_000_000,
            exp: 1_760_000_060,
            lxm: 'dev.antiphony.audio.createPost',
            jti: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
        });

        const verified = await crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            pair.publicKey,
            base64UrlToBytes(sigB64),
            new TextEncoder().encode(`${headerB64}.${payloadB64}`),
        );
        expect(verified).toBe(true);
    });

    it('emits distinct random jti values by default, accepts custom jti, allows omitting jti, and rejects empty jti', async () => {
        const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
            'sign',
            'verify',
        ]);
        const base = {
            iss: 'did:web:did.voxpop.audio',
            aud: 'did:web:api.antiphony.dev',
            privateKey: pair.privateKey,
            operation: { kind: 'xrpc' as const, lxm: 'dev.antiphony.audio.getPost' },
            nowSec: 1_760_000_000,
        };

        const tok1 = await signServiceAuth(base);
        const tok2 = await signServiceAuth(base);
        const jti1 = (decodeSegment(tok1.split('.')[1]) as { jti?: unknown }).jti;
        const jti2 = (decodeSegment(tok2.split('.')[1]) as { jti?: unknown }).jti;
        expect(jti1).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(jti2).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(jti1).not.toBe(jti2);

        const signerDefault = createServiceAuthSigner({
            iss: base.iss,
            aud: base.aud,
            privateKey: pair.privateKey,
        });
        const sTok1 = await signerDefault(base.operation);
        const sTok2 = await signerDefault(base.operation);
        const sJti1 = (decodeSegment(sTok1.split('.')[1]) as { jti?: unknown }).jti;
        const sJti2 = (decodeSegment(sTok2.split('.')[1]) as { jti?: unknown }).jti;
        expect(sJti1).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(sJti2).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(sJti1).not.toBe(sJti2);

        const custom = await signServiceAuth({ ...base, jti: 'custom-jti-123' });
        expect((decodeSegment(custom.split('.')[1]) as { jti?: unknown }).jti).toBe('custom-jti-123');

        const omittedFalse = await signServiceAuth({ ...base, jti: false });
        expect('jti' in (decodeSegment(omittedFalse.split('.')[1]) as Record<string, unknown>)).toBe(false);

        const omittedNull = await signServiceAuth({ ...base, jti: null });
        expect('jti' in (decodeSegment(omittedNull.split('.')[1]) as Record<string, unknown>)).toBe(false);

        const signerFalse = createServiceAuthSigner({
            iss: base.iss,
            aud: base.aud,
            privateKey: pair.privateKey,
            jti: false,
        });
        const sfTok = await signerFalse(base.operation);
        expect('jti' in (decodeSegment(sfTok.split('.')[1]) as Record<string, unknown>)).toBe(false);

        const signerNull = createServiceAuthSigner({
            iss: base.iss,
            aud: base.aud,
            privateKey: pair.privateKey,
            jti: null,
        });
        const snTok = await signerNull(base.operation);
        expect('jti' in (decodeSegment(snTok.split('.')[1]) as Record<string, unknown>)).toBe(false);

        await expect(signServiceAuth({ ...base, jti: '' })).rejects.toThrow(/jti must not be empty/);
    });

    it('supports PKCS#8 and JWK key imports', async () => {
        const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
            'sign',
            'verify',
        ]);
        const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
        const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);

        const keyFromPem = await importPrivateKeyPkcs8(
            `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----`,
        );
        const keyFromJwk = await importPrivateKeyJwk(jwk);

        const signerA = createServiceAuthSigner({
            iss: 'did:web:did.voxpop.audio',
            aud: 'did:web:api.antiphony.dev',
            kid: 'atproto',
            privateKey: keyFromPem,
        });
        const signerB = createServiceAuthSigner({
            iss: 'did:web:did.voxpop.audio',
            aud: 'did:web:api.antiphony.dev',
            kid: 'atproto',
            privateKey: keyFromJwk,
        });

        const tokA = await signerA({ kind: 'xrpc', lxm: 'dev.antiphony.audio.createPost' });
        const tokB = await signerB({ kind: 'xrpc', lxm: 'dev.antiphony.audio.getPost' });

        expect((decodeSegment(tokA.split('.')[1]) as { lxm: string }).lxm).toBe('dev.antiphony.audio.createPost');
        expect((decodeSegment(tokB.split('.')[1]) as { lxm: string }).lxm).toBe('dev.antiphony.audio.getPost');
    });

    it('always emits canonical low-S P-256 signatures across 64 consecutive JWTs', async () => {
        const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
        const P256_HALF_ORDER = P256_ORDER >> 1n;

        const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
            'sign',
            'verify',
        ]);

        // 64 signatures: probability of missing a high-S without normalization is 2^-64.
        for (let i = 0; i < 64; i++) {
            const token = await signServiceAuth({
                iss: 'did:web:did.voxpop.audio',
                aud: 'did:web:api.antiphony.dev',
                privateKey: pair.privateKey,
                operation: { kind: 'xrpc', lxm: 'dev.antiphony.space.putSpace' },
                nowSec: 1_760_000_000 + i,
            });
            const [headerB64, payloadB64, sigB64] = token.split('.');
            const sigBytes = base64UrlToBytes(sigB64);
            expect(sigBytes.byteLength).toBe(64);

            let s = 0n;
            for (let j = 32; j < 64; j++) s = (s << 8n) | BigInt(sigBytes[j]!);
            expect(s > 0n && s <= P256_HALF_ORDER).toBe(true);

            const verified = await crypto.subtle.verify(
                { name: 'ECDSA', hash: 'SHA-256' },
                pair.publicKey,
                sigBytes,
                new TextEncoder().encode(`${headerB64}.${payloadB64}`),
            );
            expect(verified).toBe(true);
        }
    });
});
