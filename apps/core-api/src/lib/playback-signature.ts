import { importP256Multikey } from 'shared/utils/webhook-signature';
import { serviceSigningKeypair } from './service-signing-keypair.js';

/**
 * Signed playback for audio in a space (specs/spaces.md, Phase 2; the v2
 * signature is specs/playback-signing-with-service-did.md).
 *
 * A flat post's audio plays from a stable, unsigned proxy URL, as it always has.
 * Audio in a space plays only from a URL carrying `exp` (a Unix time in seconds)
 * and `sig`. The tenant decides who may listen (it's the space's managing app)
 * and Antiphony mints the URL for it, during hydration or
 * `dev.antiphony.audio.getPlaybackUrl`; the proxy only checks the signature.
 * Why not the protocol's space credentials: a browser's `<audio src>` can't
 * attach an HTTP message signature.
 *
 * ## The signature (v2)
 *
 * ES256 over `antiphony-playback-v2\n{objectPath}\n{exp}` with this service's
 * `#atproto` key (`ANTIPHONY_SERVICE_SIGNING_KEY`), in atproto's form: compact
 * 64-byte `r‖s`, low-S. Anyone who resolves the service's DID can verify one,
 * so no secret has to be shared for the proxy to move. The fixed tag and
 * newline keep the message from ever being a webhook body (JSON) or a JWT
 * signing input, the other things this key signs.
 *
 * Signing uses `P256Keypair` (about 0.3 ms); verifying uses WebCrypto (about
 * 0.14 ms, against 2 ms for `@atproto/crypto`'s verifier), because the proxy
 * verifies on every range request.
 *
 * v1 (an HMAC keyed by `ANTIPHONY_PLAYBACK_SECRET`) is gone: it was verified
 * for one TTL after v2 shipped, so that URLs already handed out kept playing,
 * and then removed. A 32-byte v1 signature is now simply not a valid one.
 *
 * ## No version parameter
 *
 * The version is inside the signed message. A `v` query parameter would be
 * unsigned and redundant, and a client that rebuilds the URL from `url`, `exp`
 * and `sig` would drop it. A future v3 would be told apart the way v1 and v2
 * were, by the shape of `sig`.
 *
 * `format` (an mp3 rendition, say) is deliberately outside the signature: it
 * selects another encoding of the same bytes, so a holder of a valid URL may
 * ask for it, and a telephony client can append it.
 */

/** How long a signed playback URL stays valid. Matches the old signed-URL expiry. */
export const PLAYBACK_URL_TTL_SECONDS = 3600;

const encoder = new TextEncoder();

const ES256_SIGNATURE_BYTES = 64;

/** The order of P-256, halved: a low-S signature has `s <= N / 2`. */
const P256_HALF_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n >> 1n;

function message(objectPath: string, exp: number): Uint8Array<ArrayBuffer> {
    return encoder.encode(`antiphony-playback-v2\n${objectPath}\n${exp}`);
}

function toBase64Url(bytes: Uint8Array): string {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    try {
        return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    } catch {
        return null;
    }
}

function isLowS(signature: Uint8Array): boolean {
    let s = 0n;
    for (const b of signature.subarray(32)) s = (s << 8n) | BigInt(b);
    return s <= P256_HALF_ORDER;
}

/**
 * Verification keys, imported once per isolate and Multikey. Bounded so a
 * rotation over the life of an isolate can't grow it without end: there are at
 * most two live keys (current and previous).
 */
const verifyKeys = new Map<string, Promise<CryptoKey | null>>();
const VERIFY_KEY_CACHE_LIMIT = 4;

function verifyKey(publicKeyMultibase: string): Promise<CryptoKey | null> {
    let key = verifyKeys.get(publicKeyMultibase);
    if (!key) {
        if (verifyKeys.size >= VERIFY_KEY_CACHE_LIMIT) verifyKeys.clear();
        key = importP256Multikey(publicKeyMultibase);
        verifyKeys.set(publicKeyMultibase, key);
    }
    return key;
}

/** Sign a playback URL (v2) with the service's P-256 key, as the hex the secret holds. */
export async function signPlayback(objectPath: string, exp: number, privateKeyHex: string): Promise<string> {
    const keypair = await serviceSigningKeypair(privateKeyHex);
    return toBase64Url(await keypair.sign(message(objectPath, exp)));
}

/**
 * Whether `sig` is a valid, unexpired signature for this object. `nowSeconds`
 * is injectable for tests. Any malformed input is simply not valid.
 *
 * `publicKeys` are the Multikeys a signature may be made by: the published
 * key and, during a rotation, the previous one.
 */
export async function verifyPlayback(input: {
    objectPath: string;
    exp: string | undefined;
    sig: string | undefined;
    publicKeys: readonly string[];
    nowSeconds?: number;
}): Promise<boolean> {
    const { objectPath } = input;
    if (!input.exp || !input.sig || !/^\d{1,12}$/.test(input.exp)) return false;
    const exp = Number(input.exp);
    const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (exp < now) return false;
    const sig = fromBase64Url(input.sig);
    if (!sig || sig.length !== ES256_SIGNATURE_BYTES || !isLowS(sig)) return false;

    const data = message(objectPath, exp);
    for (const publicKey of input.publicKeys) {
        const key = await verifyKey(publicKey);
        if (key && (await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, data))) {
            return true;
        }
    }
    return false;
}
