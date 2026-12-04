/**
 * Verifying an Antiphony webhook signature (`specs/enrichment-webhooks.md`).
 *
 * Outbound webhooks are signed with Antiphony's own P-256 `#atproto` key
 * (`ANTIPHONY_SERVICE_SIGNING_KEY`, published in `/.well-known/did.json`),
 * sending `X-Antiphony-Signature: es256=<base64url>` over the raw request body
 * bytes. Uses pure WebCrypto (`globalThis.crypto.subtle`) and a minimal
 * base58btc decoder so this package stays free of runtime dependencies and runs
 * identically on Cloudflare Workers, Node, and browsers.
 */

export interface VerifyWebhookSignatureInput {
    /**
     * Antiphony's P-256 `#atproto` public key: a multibase Multikey (`zDna…`),
     * a `did:key:zDna…` string, or a pre-imported WebCrypto `CryptoKey`.
     */
    publicKey: string | CryptoKey;
    /**
     * The request body EXACTLY as received. The signature is over these bytes,
     * so read the body once, verify it, and only then parse it.
     */
    rawBody: string | Uint8Array | ArrayBuffer;
    /** The `X-Antiphony-Signature` header value (`es256=<base64url>`), or nothing if absent. */
    signatureHeader: string | null | undefined;
}

const SIGNATURE_FORMAT = /^es256=([A-Za-z0-9_-]+)$/;
const DID_KEY_PREFIX = 'did:key:';
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const P256_PUB_MULTICODEC_0 = 0x80;
const P256_PUB_MULTICODEC_1 = 0x24;

/**
 * DER prefix turning a 33-byte compressed SEC1 P-256 point into an SPKI key.
 * Works across both OpenSSL (Node) and BoringSSL (Cloudflare Workers).
 */
const SPKI_P256_COMPRESSED_PREFIX = new Uint8Array([
    0x30, 0x39, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x22, 0x00,
]);

function decodeBase58Btc(multibase: string): Uint8Array | null {
    if (!multibase.startsWith('z') || multibase.length < 2) return null;
    const input = multibase.slice(1);
    const bytes: number[] = [0];
    for (let i = 0; i < input.length; i++) {
        const value = BASE58_ALPHABET.indexOf(input[i]);
        if (value === -1) return null;
        let carry = value;
        for (let j = 0; j < bytes.length; j++) {
            carry += bytes[j] * 58;
            bytes[j] = carry & 0xff;
            carry >>= 8;
        }
        while (carry > 0) {
            bytes.push(carry & 0xff);
            carry >>= 8;
        }
    }
    let leadingZeros = 0;
    while (leadingZeros < input.length && input[leadingZeros] === '1') leadingZeros++;
    const out = new Uint8Array(leadingZeros + bytes.length);
    for (let i = 0; i < bytes.length; i++) {
        out[out.length - 1 - i] = bytes[i];
    }
    return out;
}

function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> | null {
    if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
    const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
    try {
        const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        return out;
    } catch {
        return null;
    }
}

/**
 * Extract the `#atproto` `publicKeyMultibase` string from a resolved DID
 * document (e.g. `https://api.antiphony.dev/.well-known/did.json`).
 */
export function extractAtprotoMultikey(didDocument: unknown): string | null {
    const methods = (didDocument as { verificationMethod?: unknown[] } | null)?.verificationMethod;
    if (!Array.isArray(methods)) return null;
    for (const entry of methods) {
        if (!entry || typeof entry !== 'object') continue;
        const vm = entry as { id?: unknown; publicKeyMultibase?: unknown };
        if (typeof vm.id !== 'string' || typeof vm.publicKeyMultibase !== 'string') continue;
        if (vm.id === '#atproto' || vm.id.endsWith('#atproto')) {
            return vm.publicKeyMultibase.startsWith('z') ? vm.publicKeyMultibase : null;
        }
    }
    return null;
}

/**
 * Decode a P-256 multibase Multikey (`zDna…`) or `did:key:zDna…` into a
 * WebCrypto ECDSA P-256 verification `CryptoKey`. Returns `null` on invalid input.
 */
export async function importP256Multikey(multikeyOrDidKey: string): Promise<CryptoKey | null> {
    const multibase = multikeyOrDidKey.startsWith(DID_KEY_PREFIX)
        ? multikeyOrDidKey.slice(DID_KEY_PREFIX.length)
        : multikeyOrDidKey;
    const decoded = decodeBase58Btc(multibase);
    if (
        !decoded ||
        decoded.length !== 35 ||
        decoded[0] !== P256_PUB_MULTICODEC_0 ||
        decoded[1] !== P256_PUB_MULTICODEC_1
    ) {
        return null;
    }
    const point = decoded.subarray(2);
    if (point[0] !== 0x02 && point[0] !== 0x03) return null;

    const spki = new Uint8Array(SPKI_P256_COMPRESSED_PREFIX.length + point.length);
    spki.set(SPKI_P256_COMPRESSED_PREFIX, 0);
    spki.set(point, SPKI_P256_COMPRESSED_PREFIX.length);

    try {
        return await globalThis.crypto.subtle.importKey(
            'spki',
            spki,
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['verify'],
        );
    } catch {
        return null;
    }
}

/**
 * Whether `signatureHeader` is a valid ES256 (P-256) signature of `rawBody`
 * under Antiphony's `#atproto` public key.
 *
 * Resolves `false` for every bad input (missing header, wrong prefix, malformed
 * key or signature, wrong bytes) and never throws for them.
 */
export async function verifyWebhookSignature({
    publicKey,
    rawBody,
    signatureHeader,
}: VerifyWebhookSignatureInput): Promise<boolean> {
    if (typeof signatureHeader !== 'string') return false;
    const match = SIGNATURE_FORMAT.exec(signatureHeader);
    if (!match) return false;

    const signature = decodeBase64Url(match[1]);
    // Raw IEEE P1363 P-256 signature is always 64 bytes (r || s).
    if (!signature || signature.byteLength !== 64) return false;

    const key = typeof publicKey === 'string' ? await importP256Multikey(publicKey) : publicKey;
    if (!key) return false;

    const data = typeof rawBody === 'string' ? new TextEncoder().encode(rawBody) : bytesOf(rawBody);
    try {
        return await globalThis.crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            key,
            signature,
            data,
        );
    } catch {
        return false;
    }
}

function bytesOf(body: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
    return body instanceof Uint8Array ? new Uint8Array(body) : new Uint8Array(body.slice(0));
}
