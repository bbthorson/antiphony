import { describe, it, expect, vi } from 'vitest';
import { P256Keypair, Secp256k1Keypair } from '@atproto/crypto';
import { verifyAtprotoServiceAuth } from './atproto-service-auth.js';

function b64url(input: Uint8Array | string): string {
    const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signJwt(
    keypair: P256Keypair | Secp256k1Keypair,
    alg: 'ES256' | 'ES256K',
    claims: Record<string, unknown>,
): Promise<string> {
    const header = b64url(JSON.stringify({ typ: 'JWT', alg }));
    const payload = b64url(JSON.stringify(claims));
    const sig = await keypair.sign(new TextEncoder().encode(`${header}.${payload}`));
    return `${header}.${payload}.${b64url(sig)}`;
}

const AUD = 'did:web:api.antiphony.dev';
const LXM = 'dev.antiphony.audio.getPost';
const ISS = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';
const NOW = 1_760_000_000;

describe('verifyAtprotoServiceAuth', () => {
    it('accepts a valid ES256 (P-256) and ES256K (secp256k1) service-auth JWT', async () => {
        const p256 = await P256Keypair.create();
        const jwtP256 = await signJwt(p256, 'ES256', { iss: ISS, aud: AUD, lxm: LXM, iat: NOW, exp: NOW + 60 });
        const res1 = await verifyAtprotoServiceAuth(jwtP256, {
            expectedAudience: AUD,
            expectedLxm: LXM,
            nowSec: NOW,
            resolveDidKey: async () => p256.did(),
        });
        expect(res1).toEqual({
            ok: true,
            iss: ISS,
            claims: { iss: ISS, aud: AUD, lxm: LXM, iat: NOW, exp: NOW + 60 },
        });

        const k256 = await Secp256k1Keypair.create();
        const jwtK256 = await signJwt(k256, 'ES256K', { iss: ISS, aud: AUD, lxm: LXM, exp: NOW + 60 });
        const res2 = await verifyAtprotoServiceAuth(jwtK256, {
            expectedAudience: AUD,
            expectedLxm: LXM,
            nowSec: NOW,
            resolveDidKey: async () => k256.did(),
        });
        expect(res2.ok).toBe(true);
    });

    it('rejects when expectedAudience is unconfigured', async () => {
        const res = await verifyAtprotoServiceAuth('a.b.c', {
            expectedAudience: undefined,
            expectedLxm: LXM,
        });
        expect(res).toEqual({ ok: false, reason: 'audience-unconfigured' });
    });

    it('rejects malformed tokens, unsupported alg, and bad claims', async () => {
        expect(
            await verifyAtprotoServiceAuth('not-a-jwt', { expectedAudience: AUD, expectedLxm: LXM }),
        ).toEqual({ ok: false, reason: 'malformed-token' });

        const hs256 = `${b64url(JSON.stringify({ alg: 'HS256' }))}.${b64url('{}')}.${b64url('sig')}`;
        expect(
            await verifyAtprotoServiceAuth(hs256, { expectedAudience: AUD, expectedLxm: LXM }),
        ).toEqual({ ok: false, reason: 'unsupported-alg' });

        const badIss = `${b64url(JSON.stringify({ alg: 'ES256' }))}.${b64url(JSON.stringify({ iss: 'not-a-did', aud: AUD, exp: NOW + 60 }))}.${b64url('sig')}`;
        expect(
            await verifyAtprotoServiceAuth(badIss, { expectedAudience: AUD, expectedLxm: LXM }),
        ).toEqual({ ok: false, reason: 'malformed-claims' });
    });

    it('rejects bad signature, wrong audience, wrong lxm, expired, and excessive lifetime', async () => {
        const signer = await P256Keypair.create();
        const other = await P256Keypair.create();

        const validToken = await signJwt(signer, 'ES256', { iss: ISS, aud: AUD, lxm: LXM, iat: NOW, exp: NOW + 60 });
        expect(
            await verifyAtprotoServiceAuth(validToken, {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                resolveDidKey: async () => other.did(),
            }),
        ).toEqual({ ok: false, reason: 'bad-signature' });

        const wrongAud = await signJwt(signer, 'ES256', {
            iss: ISS,
            aud: 'did:web:other.example',
            lxm: LXM,
            exp: NOW + 60,
        });
        expect(
            await verifyAtprotoServiceAuth(wrongAud, {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                resolveDidKey: async () => signer.did(),
            }),
        ).toEqual({ ok: false, reason: 'audience-mismatch' });

        const wrongLxm = await signJwt(signer, 'ES256', {
            iss: ISS,
            aud: AUD,
            lxm: 'dev.antiphony.audio.getThread',
            exp: NOW + 60,
        });
        expect(
            await verifyAtprotoServiceAuth(wrongLxm, {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                resolveDidKey: async () => signer.did(),
            }),
        ).toEqual({ ok: false, reason: 'lxm-mismatch' });

        const expired = await signJwt(signer, 'ES256', { iss: ISS, aud: AUD, lxm: LXM, exp: NOW - 60 });
        expect(
            await verifyAtprotoServiceAuth(expired, {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                resolveDidKey: async () => signer.did(),
            }),
        ).toEqual({ ok: false, reason: 'expired' });

        const tooLong = await signJwt(signer, 'ES256', { iss: ISS, aud: AUD, lxm: LXM, iat: NOW, exp: NOW + 3600 });
        expect(
            await verifyAtprotoServiceAuth(tooLong, {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                resolveDidKey: async () => signer.did(),
            }),
        ).toEqual({ ok: false, reason: 'lifetime-too-long' });
    });

    it('fails closed when DID resolution throws or returns no #atproto key', async () => {
        const signer = await P256Keypair.create();
        const token = await signJwt(signer, 'ES256', { iss: ISS, aud: AUD, lxm: LXM, exp: NOW + 60 });

        expect(
            await verifyAtprotoServiceAuth(token, {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                resolveDidKey: async () => {
                    throw new Error('network error');
                },
            }),
        ).toEqual({ ok: false, reason: 'did-resolution-failed' });

        expect(
            await verifyAtprotoServiceAuth(token, {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                resolveDidKey: async () => null,
            }),
        ).toEqual({ ok: false, reason: 'no-atproto-key' });
    });

    describe('resolving the issuer through its did:web document', () => {
        // Every test above injects `resolveDidKey`, so none of them ran the real
        // resolver or `guardedDidFetch`, which is how the bug below shipped.
        // These go through `fetchImpl` instead. Each uses its own issuer: the key
        // cache is module-level and keyed by DID.

        /**
         * Stands in for the Workers runtime's `fetch`, which refuses
         * `redirect: 'error'` before sending anything. Node accepts it, so a
         * plain stub would pass the bug. The message is workerd's own.
         */
        function workersFetch(respond: (url: string) => Response): typeof fetch {
            return (async (input: string | URL | Request, init?: RequestInit) => {
                if (init?.redirect === 'error') {
                    throw new TypeError(
                        'Invalid redirect value, must be one of "follow" or "manual" ("error" won\'t be implemented since it does not make sense at the edge; use "manual" and check the response status code).',
                    );
                }
                return respond(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
            }) as typeof fetch;
        }

        function didDocument(did: string, didKey: string): string {
            return JSON.stringify({
                '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1'],
                id: did,
                verificationMethod: [
                    {
                        id: `${did}#atproto`,
                        type: 'Multikey',
                        controller: did,
                        publicKeyMultibase: didKey.slice('did:key:'.length),
                    },
                ],
            });
        }

        it('resolves a did:web key under the Workers fetch and Request constructor, which refuse redirect "error"', async () => {
            const iss = 'did:web:tenant-ok.example.com';
            const signer = await P256Keypair.create();
            const token = await signJwt(signer, 'ES256', { iss, aud: AUD, lxm: LXM, iat: NOW, exp: NOW + 60 });
            const requested: string[] = [];

            const OrigRequest = globalThis.Request;
            class WorkersRequest extends OrigRequest {
                constructor(input: RequestInfo | URL, init?: RequestInit) {
                    if (init?.redirect === 'error') {
                        throw new TypeError(
                            'Invalid redirect value, must be one of "follow" or "manual".',
                        );
                    }
                    super(input, init);
                }
            }
            globalThis.Request = WorkersRequest as unknown as typeof Request;

            try {
                const res = await verifyAtprotoServiceAuth(token, {
                    expectedAudience: AUD,
                    expectedLxm: LXM,
                    nowSec: NOW,
                    fetchImpl: workersFetch((url) => {
                        requested.push(url);
                        return new Response(didDocument(iss, signer.did()), {
                            status: 200,
                            headers: { 'content-type': 'application/json; charset=utf-8' },
                        });
                    }),
                });

                expect(res.ok).toBe(true);
                expect(requested).toEqual(['https://tenant-ok.example.com/.well-known/did.json']);
            } finally {
                globalThis.Request = OrigRequest;
            }
        });

        it('refuses a DID document served through a redirect', async () => {
            const iss = 'did:web:tenant-redirects.example.com';
            const signer = await P256Keypair.create();
            const token = await signJwt(signer, 'ES256', { iss, aud: AUD, lxm: LXM, iat: NOW, exp: NOW + 60 });

            const res = await verifyAtprotoServiceAuth(token, {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                fetchImpl: workersFetch(
                    () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/did.json' } }),
                ),
            });

            expect(res).toEqual({ ok: false, reason: 'did-resolution-failed' });
        });

        it('rejects OAuth and DPoP token typ headers', async () => {
            const signer = await P256Keypair.create();
            for (const typ of ['at+jwt', 'refresh+jwt', 'dpop+jwt', 'AT+JWT']) {
                const header = b64url(JSON.stringify({ typ, alg: 'ES256' }));
                const payload = b64url(JSON.stringify({ iss: ISS, aud: AUD, lxm: LXM, iat: NOW, exp: NOW + 60 }));
                const sig = await signer.sign(new TextEncoder().encode(`${header}.${payload}`));
                const token = `${header}.${payload}.${b64url(sig)}`;
                expect(
                    await verifyAtprotoServiceAuth(token, {
                        expectedAudience: AUD,
                        expectedLxm: LXM,
                        nowSec: NOW,
                        resolveDidKey: async () => signer.did(),
                    }),
                ).toEqual({ ok: false, reason: 'invalid-typ' });
            }
        });

        it('refreshes a cached key once on bad-signature after rotation and updates KV', async () => {
            const iss = 'did:web:tenant-rotates.example.com';
            const keyA = await P256Keypair.create();
            const keyB = await P256Keypair.create();
            let activeKey = keyA.did();
            let fetchCount = 0;

            const kvData = new Map<string, string>();
            const mockKv = {
                async get(key: string, _type: 'json') {
                    const raw = kvData.get(key);
                    return raw ? JSON.parse(raw) : null;
                },
                async put(key: string, value: string) {
                    kvData.set(key, value);
                },
                async delete(key: string) {
                    kvData.delete(key);
                },
            };

            const fetchImpl = workersFetch(() => {
                fetchCount++;
                return new Response(didDocument(iss, activeKey), {
                    status: 200,
                    headers: { 'content-type': 'application/json; charset=utf-8' },
                });
            });

            // Populate cache + KV with Key A.
            const tokA = await signJwt(keyA, 'ES256', { iss, aud: AUD, lxm: LXM, iat: NOW, exp: NOW + 60 });
            expect(
                await verifyAtprotoServiceAuth(tokA, {
                    expectedAudience: AUD,
                    expectedLxm: LXM,
                    nowSec: NOW,
                    kv: mockKv,
                    fetchImpl,
                }),
            ).toMatchObject({ ok: true, iss });
            expect(fetchCount).toBe(1);

            // Rotate DID doc to Key B within the 1-hour cache TTL.
            activeKey = keyB.did();
            const tokB = await signJwt(keyB, 'ES256', {
                iss,
                aud: AUD,
                lxm: LXM,
                iat: NOW + 10,
                exp: NOW + 70,
            });
            expect(
                await verifyAtprotoServiceAuth(tokB, {
                    expectedAudience: AUD,
                    expectedLxm: LXM,
                    nowSec: NOW + 10,
                    kv: mockKv,
                    fetchImpl,
                }),
            ).toMatchObject({ ok: true, iss });
            expect(fetchCount).toBe(2);
            expect(JSON.parse(kvData.get(`didkey:${iss}`)!)).toMatchObject({ didKey: keyB.did() });
        });

        it('rate-limits cache-bypass refreshes to at most once per 60s under forged bad-signature floods', async () => {
            const iss = 'did:web:tenant-cooldown.example.com';
            const realKey = await P256Keypair.create();
            const attackerKey = await P256Keypair.create();
            let fetchCount = 0;

            const fetchImpl = workersFetch(() => {
                fetchCount++;
                return new Response(didDocument(iss, realKey.did()), {
                    status: 200,
                    headers: { 'content-type': 'application/json; charset=utf-8' },
                });
            });

            // Seed cache with realKey.
            const goodTok = await signJwt(realKey, 'ES256', { iss, aud: AUD, lxm: LXM, iat: NOW, exp: NOW + 60 });
            expect(
                await verifyAtprotoServiceAuth(goodTok, {
                    expectedAudience: AUD,
                    expectedLxm: LXM,
                    nowSec: NOW,
                    fetchImpl,
                }),
            ).toMatchObject({ ok: true, iss });
            expect(fetchCount).toBe(1);

            // Send 5 forged tokens within the 60s cooldown window: only 1 refresh fetch should happen.
            for (let i = 0; i < 5; i++) {
                const forged = await signJwt(attackerKey, 'ES256', {
                    iss,
                    aud: AUD,
                    lxm: LXM,
                    iat: NOW + i,
                    exp: NOW + 60 + i,
                });
                expect(
                    await verifyAtprotoServiceAuth(forged, {
                        expectedAudience: AUD,
                        expectedLxm: LXM,
                        nowSec: NOW + i,
                        fetchImpl,
                    }),
                ).toEqual({ ok: false, reason: 'bad-signature' });
            }
            expect(fetchCount).toBe(2);
        });

        const forged = (iss: string, now = NOW) =>
            P256Keypair.create().then((k) => signJwt(k, 'ES256', { iss, aud: AUD, lxm: LXM, iat: now, exp: now + 60 }));
        const verify = (token: string, fetchImpl: typeof fetch, extra = {}) =>
            verifyAtprotoServiceAuth(token, {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                fetchImpl,
                ...extra,
            });

        it('refuses an issuer that is not allowed before any lookup', async () => {
            let fetches = 0;
            const fetchImpl = workersFetch(() => {
                fetches++;
                return new Response(null, { status: 404 });
            });
            const token = await forged('did:web:unlisted.example.com');
            expect(await verify(token, fetchImpl, { isAllowedIssuer: () => false })).toEqual({
                ok: false,
                reason: 'issuer-not-allowed',
            });
            expect(fetches).toBe(0);
        });

        it('remembers a failed lookup briefly, then tries again', async () => {
            let fetches = 0;
            const fetchImpl = workersFetch(() => {
                fetches++;
                return new Response(null, { status: 404 });
            });
            const token = await forged('did:web:no-document.example.com');
            for (let i = 0; i < 5; i++) {
                expect(await verify(token, fetchImpl)).toEqual({ ok: false, reason: 'did-resolution-failed' });
            }
            expect(fetches).toBe(1);

            await verify(token, fetchImpl, { nowSec: NOW + 11 });
            expect(fetches).toBe(2);
        });

        it('stops reading a DID document that never ends', async () => {
            let sent = 0;
            const fetchImpl = workersFetch(
                () =>
                    new Response(
                        new ReadableStream({
                            pull(controller) {
                                // Ends eventually, so an uncapped read fails here rather than hanging.
                                if (sent >= 8 * 1024 * 1024) return controller.close();
                                sent += 64 * 1024;
                                controller.enqueue(new Uint8Array(64 * 1024));
                            },
                        }),
                    ),
            );
            const token = await forged('did:web:endless.example.com');
            expect(await verify(token, fetchImpl)).toEqual({ ok: false, reason: 'did-resolution-failed' });
            expect(sent).toBeLessThan(1024 * 1024);
        });

        it('times out a DID document whose body stalls after the headers', async () => {
            vi.useFakeTimers();
            try {
                const fetchImpl = (async (_url: unknown, init?: RequestInit) =>
                    new Response(
                        new ReadableStream({
                            start(controller) {
                                init!.signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
                            },
                        }),
                    )) as typeof fetch;
                const token = await forged('did:web:stalls.example.com');
                const pending = verify(token, fetchImpl);
                await vi.advanceTimersByTimeAsync(5_000);
                expect(await pending).toEqual({ ok: false, reason: 'did-resolution-failed' });
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe('replayGuard and legacy PIN_CACHE compatibility', () => {
        it('claims jti once, rejects replay, allows missing jti by default, and enforces requireJti when set', async () => {
            const signer = await P256Keypair.create();
            const seen = new Set<string>();
            const claim = vi.fn(async (key: string) => {
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
            const replayGuard = { claim };

            const withJti = await signJwt(signer, 'ES256', {
                iss: ISS,
                aud: AUD,
                lxm: LXM,
                iat: NOW,
                exp: NOW + 60,
                jti: 'unique-jti-1',
            });
            const opts = {
                expectedAudience: AUD,
                expectedLxm: LXM,
                nowSec: NOW,
                resolveDidKey: async () => signer.did(),
                replayGuard,
            };

            expect((await verifyAtprotoServiceAuth(withJti, opts)).ok).toBe(true);
            expect(claim).toHaveBeenCalledWith(`${ISS} unique-jti-1`, NOW + 90);
            expect(await verifyAtprotoServiceAuth(withJti, opts)).toEqual({
                ok: false,
                reason: 'replayed',
            });

            const withoutJti = await signJwt(signer, 'ES256', {
                iss: ISS,
                aud: AUD,
                lxm: LXM,
                iat: NOW,
                exp: NOW + 60,
            });
            expect((await verifyAtprotoServiceAuth(withoutJti, opts)).ok).toBe(true);
            expect(await verifyAtprotoServiceAuth(withoutJti, { ...opts, requireJti: true })).toEqual({
                ok: false,
                reason: 'missing-jti',
            });
        });

        it('does not claim jti for expired or invalid tokens', async () => {
            const signer = await P256Keypair.create();
            const claim = vi.fn(async () => true);
            const expired = await signJwt(signer, 'ES256', {
                iss: ISS,
                aud: AUD,
                lxm: LXM,
                iat: NOW - 120,
                exp: NOW - 60,
                jti: 'expired-jti',
            });

            expect(
                await verifyAtprotoServiceAuth(expired, {
                    expectedAudience: AUD,
                    expectedLxm: LXM,
                    nowSec: NOW,
                    resolveDidKey: async () => signer.did(),
                    replayGuard: { claim },
                }),
            ).toEqual({ ok: false, reason: 'expired' });
            expect(claim).not.toHaveBeenCalled();
        });

        it('returns replay-check-failed when createPostgresReplayGuard query throws', async () => {
            const { createPostgresReplayGuard } = await import('./atproto-service-auth.js');
            const signer = await P256Keypair.create();
            const token = await signJwt(signer, 'ES256', {
                iss: ISS,
                aud: AUD,
                lxm: LXM,
                iat: NOW,
                exp: NOW + 60,
                jti: 'db-err-jti',
            });
            const guard = createPostgresReplayGuard({
                query: async () => {
                    throw new Error('connection refused');
                },
            });

            expect(
                await verifyAtprotoServiceAuth(token, {
                    expectedAudience: AUD,
                    expectedLxm: LXM,
                    nowSec: NOW,
                    resolveDidKey: async () => signer.did(),
                    replayGuard: guard,
                }),
            ).toEqual({ ok: false, reason: 'replay-check-failed' });
        });

        it('reads legacy { didKey, resolvedAt } PIN_CACHE KV entries without refetching', async () => {
            const iss = 'did:web:legacy-kv.example.com';
            const signer = await P256Keypair.create();
            const fetchImpl = vi.fn(async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
            const kvData = new Map<string, unknown>([
                [`didkey:${iss}`, { didKey: signer.did(), resolvedAt: NOW * 1000 }],
            ]);
            const kv = {
                async get(key: string, _type: 'json') {
                    return kvData.get(key) ?? null;
                },
                async put(key: string, value: string) {
                    kvData.set(key, JSON.parse(value));
                },
                async delete(key: string) {
                    kvData.delete(key);
                },
            };

            const token = await signJwt(signer, 'ES256', {
                iss,
                aud: AUD,
                lxm: LXM,
                iat: NOW,
                exp: NOW + 60,
            });
            expect(
                await verifyAtprotoServiceAuth(token, {
                    expectedAudience: AUD,
                    expectedLxm: LXM,
                    nowSec: NOW,
                    kv,
                    fetchImpl,
                }),
            ).toMatchObject({ ok: true, iss });
            expect(fetchImpl).not.toHaveBeenCalled();
        });
    });
});
