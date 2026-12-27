/**
 * WebCrypto ES256 (P-256) signer for AT Protocol inter-service JWTs sent in
 * `Authorization: Bearer <jwt>` to Antiphony (`apps/core-api/src/lib/atproto-service-auth.ts`).
 *
 * Pure WebCrypto (`crypto.subtle`) with zero external dependencies, so it runs
 * identically on Cloudflare Workers, Node 22+, Deno, and Bun.
 */

export type ServiceAuthOperation = { kind: 'xrpc'; lxm: string };

export interface SignServiceAuthOptions {
    /** Tenant app DID (`did:web:...` or `did:plc:...`). */
    iss: string;
    /** Target Antiphony service DID (e.g. `did:web:api.antiphony.dev`). */
    aud: string;
    /** Key fragment matching the DID document's `verificationMethod` (defaults to `atproto`). */
    kid?: string;
    /** WebCrypto ECDSA P-256 private key (`sign` usage). */
    privateKey: CryptoKey;
    /** The XRPC method (`lxm`) this token is bound to. */
    operation: ServiceAuthOperation;
    /** Lifetime in seconds (default 60; core-api refuses > 600). */
    lifetimeSec?: number;
    /**
     * Replay identifier claim. Defaults to 16 random bytes encoded as base64url.
     * Pass a non-empty string to supply your own, or `false`/`null` to omit it.
     */
    jti?: string | false | null;
    /** Override current epoch seconds (tests). */
    nowSec?: number;
}

export type ServiceAuthSigner = (operation: ServiceAuthOperation) => Promise<string>;

export interface ServiceAuthSignerConfig {
    iss: string;
    aud: string;
    kid?: string;
    privateKey: CryptoKey;
    lifetimeSec?: number;
    /** Pass `false` or `null` to omit `jti` by default. */
    jti?: false | null;
}

function bytesToBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function jsonToBase64Url(value: unknown): string {
    return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/** Import a PKCS#8 PEM or base64-encoded P-256 private key for ES256 signing. */
export async function importPrivateKeyPkcs8(pemOrBase64: string): Promise<CryptoKey> {
    const cleaned = pemOrBase64
        .replace(/-----BEGIN PRIVATE KEY-----/g, '')
        .replace(/-----END PRIVATE KEY-----/g, '')
        .replace(/\s+/g, '');
    const binary = atob(cleaned);
    const der = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) der[i] = binary.charCodeAt(i);
    return crypto.subtle.importKey(
        'pkcs8',
        der,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign'],
    );
}

/** Import a P-256 JWK private key for ES256 signing. */
export async function importPrivateKeyJwk(jwk: JsonWebKey): Promise<CryptoKey> {
    return crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign'],
    );
}

/** NIST P-256 (secp256r1) curve order `n` and half-order `floor(n / 2)`. */
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_ORDER = P256_ORDER >> 1n;

/**
 * Normalize a 64-byte raw IEEE P1363 P-256 `(r || s)` signature to canonical
 * low-S (`s <= floor(n / 2)`), as required by the AT Protocol Cryptography
 * Spec and enforced by `@atproto/crypto`'s `verifySignature`. WebCrypto
 * `crypto.subtle.sign` emits unnormalized `s` ~50% of the time.
 */
function normalizeLowS(sig: Uint8Array): Uint8Array {
    if (sig.length !== 64) return sig;
    let s = 0n;
    for (let i = 32; i < 64; i++) {
        s = (s << 8n) | BigInt(sig[i]!);
    }
    if (s <= P256_HALF_ORDER) return sig;

    const out = new Uint8Array(sig);
    let lowS = P256_ORDER - s;
    for (let i = 63; i >= 32; i--) {
        out[i] = Number(lowS & 0xffn);
        lowS >>= 8n;
    }
    return out;
}

function resolveJti(jti: string | false | null | undefined): string | undefined {
    if (jti === false || jti === null) return undefined;
    if (jti === undefined) {
        return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    }
    if (jti.length === 0) {
        throw new Error('signServiceAuth: jti must not be empty');
    }
    return jti;
}

/** Mint a single short-lived ES256 ATProto service-auth JWT. */
export async function signServiceAuth(opts: SignServiceAuthOptions): Promise<string> {
    const iat = opts.nowSec ?? Math.floor(Date.now() / 1000);
    const exp = iat + (opts.lifetimeSec ?? 60);
    const rawKid = opts.kid ?? 'atproto';
    const kid = rawKid.startsWith('#') ? rawKid.slice(1) : rawKid;
    const jti = resolveJti(opts.jti);

    const header = { typ: 'JWT', alg: 'ES256', kid };
    const payload = {
        iss: opts.iss,
        aud: opts.aud,
        iat,
        exp,
        lxm: opts.operation.lxm,
        ...(jti !== undefined ? { jti } : {}),
    };

    const signingInput = `${jsonToBase64Url(header)}.${jsonToBase64Url(payload)}`;
    const sigBuffer = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        opts.privateKey,
        new TextEncoder().encode(signingInput),
    );
    const sigBytes = normalizeLowS(new Uint8Array(sigBuffer));
    return `${signingInput}.${bytesToBase64Url(sigBytes)}`;
}

/** Create a reusable signer bound to one tenant DID and private key. */
export function createServiceAuthSigner(config: ServiceAuthSignerConfig): ServiceAuthSigner {
    return (operation) =>
        signServiceAuth({
            iss: config.iss,
            aud: config.aud,
            kid: config.kid,
            privateKey: config.privateKey,
            lifetimeSec: config.lifetimeSec,
            ...(config.jti !== undefined ? { jti: config.jti } : {}),
            operation,
        });
}
