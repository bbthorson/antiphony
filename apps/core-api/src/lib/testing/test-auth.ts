import { P256Keypair } from '@atproto/crypto';
import { requestLxm, resetDidKeyCache, seedDidKeyCache } from '../atproto-service-auth.js';
import { markTenantRegistered, resetRegisteredTenantCache } from '../../middleware/auth.js';

/**
 * Test helper for ATProto-native tenant authentication.
 *
 * Generates and caches a P-256 keypair per test DID, seeds the DID key cache
 * (`seedDidKeyCache`), adds the DID to `ANTIPHONY_ALLOWED_APP_DIDS`, sets
 * `ANTIPHONY_PUBLIC_BASE_URL` if unset, optionally marks the tenant registered,
 * and mints valid ES256 ATProto service-auth JWTs for XRPC calls.
 */

const DEFAULT_BASE_URL = 'https://api.antiphony.dev';
const DEFAULT_AUD = 'did:web:api.antiphony.dev';

const keypairs = new Map<string, Promise<P256Keypair>>();

function getKeypair(did: string): Promise<P256Keypair> {
    let kp = keypairs.get(did);
    if (!kp) {
        kp = P256Keypair.create();
        keypairs.set(did, kp);
    }
    return kp;
}

function b64url(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64url');
}

function jsonB64url(obj: unknown): string {
    return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

export async function seedTestTenant(
    did: string,
    opts: { registered?: boolean } = {},
): Promise<{ did: string; didKey: string }> {
    if (!process.env.ANTIPHONY_PUBLIC_BASE_URL) {
        process.env.ANTIPHONY_PUBLIC_BASE_URL = DEFAULT_BASE_URL;
    }
    const existing = (process.env.ANTIPHONY_ALLOWED_APP_DIDS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    if (!existing.includes(did)) {
        existing.push(did);
        process.env.ANTIPHONY_ALLOWED_APP_DIDS = existing.join(',');
    }

    const kp = await getKeypair(did);
    const didKey = kp.did();
    seedDidKeyCache(did, didKey);
    if (opts.registered !== false) {
        markTenantRegistered(did);
    }
    return { did, didKey };
}

export async function signTestJwt(
    did: string,
    _method: string,
    path: string,
    opts: { aud?: string; expOffsetSec?: number; jti?: string | false } = {},
): Promise<string> {
    const kp = await getKeypair(did);
    const now = Math.floor(Date.now() / 1000);
    const cleanPath = path.split('?')[0];
    const lxm = requestLxm(cleanPath);
    const jti =
        opts.jti === false
            ? undefined
            : (opts.jti ?? b64url(crypto.getRandomValues(new Uint8Array(16))));
    const header = { typ: 'JWT', alg: 'ES256', kid: 'atproto' };
    const payload = {
        iss: did,
        aud: opts.aud ?? DEFAULT_AUD,
        iat: now,
        exp: now + (opts.expOffsetSec ?? 60),
        ...(lxm ? { lxm } : {}),
        ...(jti !== undefined ? { jti } : {}),
    };
    const signingInput = `${jsonB64url(header)}.${jsonB64url(payload)}`;
    const sig = await kp.sign(new TextEncoder().encode(signingInput));
    return `${signingInput}.${b64url(sig)}`;
}

export async function testAuthHeader(
    did: string,
    method: string,
    path: string,
    opts?: { aud?: string; expOffsetSec?: number; jti?: string | false },
): Promise<string> {
    return `Bearer ${await signTestJwt(did, method, path, opts)}`;
}

export function resetTestTenants(): void {
    resetDidKeyCache();
    resetRegisteredTenantCache();
    delete process.env.ANTIPHONY_ALLOWED_APP_DIDS;
}
