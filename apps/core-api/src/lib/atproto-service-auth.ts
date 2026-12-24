import { verifySignature } from '@atproto/crypto';
import { isValidDid } from '@atproto/syntax';
import { didPlcToUrl, didWebToUrl, type PinCacheKV } from './app-did.js';
import { logger } from './logger.js';
import { readCapped } from './read-capped.js';

/**
 * Verify AT Protocol inter-service authentication JWTs
 * (https://atproto.com/specs/xrpc#inter-service-authentication-temporary-specification;
 * specs/xrpc-surface.md D-2).
 *
 * This is the sole application credential for Antiphony: every `/xrpc/<nsid>`
 * request carries `lxm: "<nsid>"` (standard ATProto service auth).
 *
 * ## Order of operations
 *
 * Structure → claims shape (`iss` DID) → issuer allowlist, where the route has one
 * (`isAllowedIssuer`) → key resolution (cached isolate + KV) → **signature** →
 * temporal & scope claims (`aud`, `lxm`, `exp`, `iat`).
 *
 * Nothing is trusted before the signature verifies against the issuer's
 * `#atproto` key. The allowlist check comes first because it only ever REFUSES on
 * the unverified `iss`: resolving a key means fetching a URL the token's author
 * chose, so without it anyone could make this service send requests anywhere.
 */

const DOC_TIMEOUT_MS = 5_000;
/** Far above any real DID document. */
const DOC_MAX_BYTES = 256 * 1024;
const CLOCK_SKEW_SEC = 30;
const MAX_LIFETIME_SEC = 600; // 10 minutes
const ALLOWED_ALGS = new Set(['ES256', 'ES256K']);
const DISALLOWED_TYPS = new Set(['at+jwt', 'refresh+jwt', 'dpop+jwt']);

const KEY_FRESH_MS = 60 * 60 * 1000; // 1 hour
const KEY_STALE_TOLERANCE_MS = 24 * 60 * 60 * 1000; // 24 hours
const KEY_RETRY_BACKOFF_MS = 60 * 1000; // 1 minute
/**
 * How long a lookup that found no usable key is remembered. Short, because it also
 * delays a tenant whose DID host had a blip; it only has to stop one bad DID from
 * costing a fetch per request.
 */
const KEY_FAILURE_TTL_MS = 10 * 1000;
/** Issuers are caller-chosen on public routes, so the isolate caches are bounded. */
const KEY_CACHE_MAX_ENTRIES = 1_000;

/**
 * Derive the expected XRPC lexicon method (`lxm`) from an HTTP path (without
 * query string). Returns null for non-`/xrpc/` paths.
 */
export function requestLxm(path: string): string | null {
    const XRPC_PREFIX = '/xrpc/';
    if (!path.startsWith(XRPC_PREFIX)) return null;
    const lxm = path.slice(XRPC_PREFIX.length);
    return lxm || null;
}

export type AtprotoServiceAuthFailure =
    | 'malformed-token'
    | 'unsupported-alg'
    | 'invalid-typ'
    | 'malformed-claims'
    | 'issuer-not-allowed'
    | 'audience-unconfigured'
    | 'did-resolution-failed'
    | 'no-atproto-key'
    | 'bad-signature'
    | 'audience-mismatch'
    | 'lxm-mismatch'
    | 'expired'
    | 'not-yet-valid'
    | 'lifetime-too-long';

export interface AtprotoServiceAuthClaims {
    iss: string;
    aud: string;
    exp: number;
    iat?: number;
    lxm?: string;
    jti?: string;
}

export type AtprotoServiceAuthResult =
    | { ok: true; iss: string; claims: AtprotoServiceAuthClaims }
    | { ok: false; reason: AtprotoServiceAuthFailure };

export interface VerifyAtprotoServiceAuthOptions {
    /** This deployment's own service DID (`did:web:api.antiphony.dev`). */
    expectedAudience: string | undefined;
    /** The XRPC NSID being called (`dev.antiphony.audio.getPost`, etc.). */
    expectedLxm?: string;
    /**
     * Refuse an issuer before resolving its key. Pass it wherever only allowlisted
     * applications are accepted; omit it only where any DID may call.
     */
    isAllowedIssuer?: (iss: string) => boolean;
    /** Shared KV namespace (`PIN_CACHE`) for caching resolved `#atproto` keys across isolates. */
    kv?: PinCacheKV;
    /** Override current epoch seconds (tests). */
    nowSec?: number;
    /** Override DID → `#atproto` `did:key:...` resolution (tests). */
    resolveDidKey?: (iss: string) => Promise<string | null>;
    /** Override `fetch` used by the default DID resolver (tests). */
    fetchImpl?: typeof fetch;
}

interface CachedDidKey {
    didKey: string;
    resolvedAt: number;
    retryNotBefore?: number;
    refreshNotBefore?: number;
}

const didKeyCache = new Map<string, CachedDidKey>();
/** DID → when a lookup that found no usable key may be tried again. */
const failedLookups = new Map<string, number>();

/** Insert as the newest entry, dropping the oldest once the cache is full. */
function setBounded<V>(cache: Map<string, V>, key: string, value: V): void {
    cache.delete(key);
    if (cache.size >= KEY_CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
}

/** Test hook: pre-populate the DID → `#atproto` `did:key:...` cache without network I/O. */
export function seedDidKeyCache(did: string, didKey: string, nowMs: number = Date.now()): void {
    setBounded(didKeyCache, did, { didKey, resolvedAt: nowMs });
}

/** Test hook: clear the isolate-local DID key cache. */
export function resetDidKeyCache(): void {
    didKeyCache.clear();
    failedLookups.clear();
}

function decodeBase64Url(segment: string): Uint8Array | null {
    if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
    try {
        const padded = segment + '='.repeat((4 - (segment.length % 4)) % 4);
        const std = padded.replace(/-/g, '+').replace(/_/g, '/');
        return new Uint8Array(Buffer.from(std, 'base64'));
    } catch {
        return null;
    }
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
}

function isDisallowedDidHost(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
        return true;
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
        const [a, b] = h.split('.').map(Number);
        if (
            a === 0 ||
            a === 10 ||
            a === 127 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127)
        ) {
            return true;
        }
    }
    if (h.includes(':')) {
        if (
            h === '::1' ||
            h === '::' ||
            h.startsWith('fe80:') ||
            h.startsWith('fc') ||
            h.startsWith('fd') ||
            h.startsWith('::ffff:')
        ) {
            return true;
        }
    }
    return false;
}

/**
 * HTTPS-only, no-redirect fetch of a DID document. The timeout covers the body as
 * well as the headers, and the body is capped: the host is whatever the caller's
 * DID names, so it may stall or stream without end.
 *
 * Redirects are refused by hand, with `redirect: 'manual'` and a status check,
 * NOT with `redirect: 'error'`. The Workers runtime does not implement `'error'`:
 * it throws `TypeError: Invalid redirect value, must be one of "follow" or
 * "manual"` before any request is sent. Node accepts it, so tests passed while
 * every production DID lookup failed as `did-resolution-failed`. The library
 * resolver passes `'error'` itself; this wrapper overwrites `redirect`, so the
 * library's value never reaches the runtime.
 */
async function fetchDidDocument(iss: string, href: string, fetchImpl: typeof fetch): Promise<unknown> {
    const url = new URL(href);
    if (url.protocol !== 'https:') {
        throw new Error(`refused non-HTTPS DID document fetch: ${url.protocol}`);
    }
    if (isDisallowedDidHost(url.hostname)) {
        throw new Error(`refused DID document fetch to disallowed host: ${url.hostname}`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOC_TIMEOUT_MS);
    try {
        const res = await fetchImpl(href, {
            headers: { accept: 'application/did+ld+json,application/json' },
            redirect: 'manual',
            signal: controller.signal,
        });
        // A 3xx where the runtime hands the redirect back, an
        // `opaqueredirect` where it hides it (browsers). Either way, refused.
        if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
            throw new Error(`refused DID document redirect (${res.status}) from ${url.hostname}`);
        }
        if (!res.ok) {
            throw new Error(`DID document fetch returned HTTP ${res.status} for ${iss}`);
        }
        const bytes = await readCapped(res, DOC_MAX_BYTES);
        if (typeof bytes === 'string') {
            throw new Error(`DID document body ${bytes} for ${iss}`);
        }
        return JSON.parse(new TextDecoder().decode(bytes));
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Resolve an issuer's `#atproto` verification method to a `did:key:...` string.
 *
 * Fetches the DID document directly via `didWebToUrl` / `didPlcToUrl` instead
 * of `@atproto-labs/did-resolver`: the library wraps `fetch` in
 * `@atproto-labs/fetch`'s `toRequestTransformer`, which constructs
 * `new Request(url, { redirect: 'error' })` BEFORE calling our custom `fetch`.
 * `workerd` throws a `TypeError` inside `new Request(...)` for `redirect: 'error'`,
 * breaking every production DID lookup before `fetchDidDocument` can override it.
 */
async function defaultResolveDidKey(iss: string, fetchImpl: typeof fetch): Promise<string | null> {
    const url = iss.startsWith('did:web:')
        ? didWebToUrl(iss)
        : iss.startsWith('did:plc:')
          ? didPlcToUrl(iss)
          : null;
    if (!url) {
        throw new Error(`unsupported DID method: ${iss}`);
    }

    const doc = (await fetchDidDocument(iss, url, fetchImpl)) as {
        id?: unknown;
        verificationMethod?: Array<{ id?: unknown; publicKeyMultibase?: unknown }>;
    };
    if (!doc || typeof doc !== 'object' || doc.id !== iss) {
        throw new Error(`DID document id mismatch for ${iss}`);
    }

    const methods = Array.isArray(doc.verificationMethod) ? doc.verificationMethod : [];
    for (const vm of methods) {
        if (!vm || typeof vm !== 'object' || typeof vm.id !== 'string') continue;
        const id = vm.id;
        const isAtprotoKey = id === '#atproto' || id === `${iss}#atproto` || id.endsWith('#atproto');
        if (!isAtprotoKey) continue;
        if (typeof vm.publicKeyMultibase === 'string' && vm.publicKeyMultibase.startsWith('z')) {
            return `did:key:${vm.publicKeyMultibase}`;
        }
    }
    return null;
}

async function readKvDidKey(kv: PinCacheKV, did: string): Promise<CachedDidKey | null> {
    try {
        const raw = (await kv.get(`didkey:${did}`, 'json')) as CachedDidKey | null;
        return raw && typeof raw.didKey === 'string' && typeof raw.resolvedAt === 'number' ? raw : null;
    } catch (err) {
        logger.warn({ err, did }, '[atproto-service-auth] DID key cache read failed');
        return null;
    }
}

async function writeKvDidKey(kv: PinCacheKV, did: string, entry: CachedDidKey): Promise<void> {
    try {
        await kv.put(`didkey:${did}`, JSON.stringify(entry), {
            expirationTtl: Math.floor(KEY_STALE_TOLERANCE_MS / 1000),
        });
    } catch (err) {
        logger.warn({ err, did }, '[atproto-service-auth] DID key cache write failed');
    }
}

/**
 * Resolve an issuer's `#atproto` `did:key:...` with isolate-local + KV caching.
 * Serves stale keys within 24h on transient resolution outages, and remembers a
 * lookup that found no key for `KEY_FAILURE_TTL_MS`.
 */
async function resolveDidKeyCached(
    iss: string,
    opts: { kv?: PinCacheKV; fetchImpl: typeof fetch; nowMs: number; forceRefresh?: boolean },
): Promise<{ ok: true; didKey: string | null; fromCache: boolean } | { ok: false }> {
    const local = didKeyCache.get(iss);
    if (opts.forceRefresh) {
        if (local?.refreshNotBefore !== undefined && opts.nowMs < local.refreshNotBefore) {
            return { ok: true, didKey: local.didKey, fromCache: true };
        }
        try {
            const didKey = await defaultResolveDidKey(iss, opts.fetchImpl);
            if (didKey) {
                const entry: CachedDidKey = {
                    didKey,
                    resolvedAt: opts.nowMs,
                    refreshNotBefore: opts.nowMs + KEY_RETRY_BACKOFF_MS,
                };
                setBounded(didKeyCache, iss, entry);
                if (opts.kv) await writeKvDidKey(opts.kv, iss, { didKey, resolvedAt: opts.nowMs });
            } else {
                didKeyCache.delete(iss);
                setBounded(failedLookups, iss, opts.nowMs + KEY_FAILURE_TTL_MS);
            }
            return { ok: true, didKey, fromCache: false };
        } catch (err) {
            logger.warn({ err, did: iss }, '[atproto-service-auth] DID document refresh failed');
            if (local) {
                setBounded(didKeyCache, iss, { ...local, refreshNotBefore: opts.nowMs + KEY_RETRY_BACKOFF_MS });
            }
            return { ok: false };
        }
    }

    if (local && opts.nowMs - local.resolvedAt < KEY_FRESH_MS) {
        return { ok: true, didKey: local.didKey, fromCache: true };
    }
    if (local && local.retryNotBefore !== undefined && opts.nowMs < local.retryNotBefore) {
        return { ok: true, didKey: local.didKey, fromCache: true };
    }

    if (!local && opts.kv) {
        const kvEntry = await readKvDidKey(opts.kv, iss);
        if (kvEntry && opts.nowMs - kvEntry.resolvedAt < KEY_FRESH_MS) {
            setBounded(didKeyCache, iss, kvEntry);
            return { ok: true, didKey: kvEntry.didKey, fromCache: true };
        }
    }

    const retryAt = failedLookups.get(iss);
    if (retryAt !== undefined) {
        if (opts.nowMs < retryAt) return { ok: false };
        failedLookups.delete(iss);
    }

    try {
        const didKey = await defaultResolveDidKey(iss, opts.fetchImpl);
        if (didKey) {
            const entry: CachedDidKey = { didKey, resolvedAt: opts.nowMs };
            setBounded(didKeyCache, iss, entry);
            if (opts.kv) await writeKvDidKey(opts.kv, iss, entry);
        } else {
            setBounded(failedLookups, iss, opts.nowMs + KEY_FAILURE_TTL_MS);
        }
        return { ok: true, didKey, fromCache: false };
    } catch (err) {
        // The verifier reports only `did-resolution-failed`, so this is the one
        // place the actual cause is visible. Without it, a runtime refusing the
        // fetch looked exactly like the tenant's DID host being down.
        logger.warn({ err, did: iss }, '[atproto-service-auth] DID document resolution failed');
        const lastGood = local ?? (opts.kv ? await readKvDidKey(opts.kv, iss) : null);
        if (lastGood && opts.nowMs - lastGood.resolvedAt < KEY_STALE_TOLERANCE_MS) {
            setBounded(didKeyCache, iss, { ...lastGood, retryNotBefore: opts.nowMs + KEY_RETRY_BACKOFF_MS });
            return { ok: true, didKey: lastGood.didKey, fromCache: true };
        }
        setBounded(failedLookups, iss, opts.nowMs + KEY_FAILURE_TTL_MS);
        return { ok: false };
    }
}

export async function verifyAtprotoServiceAuth(
    token: string,
    opts: VerifyAtprotoServiceAuthOptions,
): Promise<AtprotoServiceAuthResult> {
    if (!opts.expectedAudience) {
        return { ok: false, reason: 'audience-unconfigured' };
    }

    const parts = token.split('.');
    if (parts.length !== 3) return { ok: false, reason: 'malformed-token' };
    const [headerB64, payloadB64, sigB64] = parts;

    const headerBytes = decodeBase64Url(headerB64);
    const payloadBytes = decodeBase64Url(payloadB64);
    const sigBytes = decodeBase64Url(sigB64);
    if (!headerBytes || !payloadBytes || !sigBytes || sigBytes.byteLength === 0) {
        return { ok: false, reason: 'malformed-token' };
    }

    const header = parseJsonObject(headerBytes);
    if (!header || typeof header.alg !== 'string') {
        return { ok: false, reason: 'malformed-token' };
    }
    if (!ALLOWED_ALGS.has(header.alg)) {
        return { ok: false, reason: 'unsupported-alg' };
    }
    if (typeof header.typ === 'string' && DISALLOWED_TYPS.has(header.typ.toLowerCase())) {
        return { ok: false, reason: 'invalid-typ' };
    }

    const payload = parseJsonObject(payloadBytes);
    if (
        !payload ||
        typeof payload.iss !== 'string' ||
        !isValidDid(payload.iss) ||
        typeof payload.aud !== 'string' ||
        typeof payload.exp !== 'number' ||
        !Number.isFinite(payload.exp)
    ) {
        return { ok: false, reason: 'malformed-claims' };
    }
    if (payload.iat !== undefined && (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat))) {
        return { ok: false, reason: 'malformed-claims' };
    }
    if (payload.lxm !== undefined && typeof payload.lxm !== 'string') {
        return { ok: false, reason: 'malformed-claims' };
    }

    const claims: AtprotoServiceAuthClaims = {
        iss: payload.iss,
        aud: payload.aud,
        exp: payload.exp,
        ...(typeof payload.iat === 'number' ? { iat: payload.iat } : {}),
        ...(typeof payload.lxm === 'string' ? { lxm: payload.lxm } : {}),
        ...(typeof payload.jti === 'string' ? { jti: payload.jti } : {}),
    };

    // Refuses only, and before any network call. See § Order of operations.
    if (opts.isAllowedIssuer && !opts.isAllowedIssuer(claims.iss)) {
        return { ok: false, reason: 'issuer-not-allowed' };
    }

    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);

    // Resolve key and verify cryptographic signature BEFORE checking claims.
    let didKey: string | null;
    let resolvedFromCache = false;
    if (opts.resolveDidKey) {
        try {
            didKey = await opts.resolveDidKey(claims.iss);
        } catch {
            return { ok: false, reason: 'did-resolution-failed' };
        }
    } else {
        const resolved = await resolveDidKeyCached(claims.iss, {
            kv: opts.kv,
            fetchImpl: opts.fetchImpl ?? fetch,
            nowMs: nowSec * 1000,
        });
        if (!resolved.ok) return { ok: false, reason: 'did-resolution-failed' };
        didKey = resolved.didKey;
        resolvedFromCache = resolved.fromCache;
    }

    if (!didKey) {
        return { ok: false, reason: 'no-atproto-key' };
    }

    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    let validSig: boolean;
    try {
        validSig = await verifySignature(didKey, signingInput, sigBytes);
    } catch {
        validSig = false;
    }
    if (!validSig && !opts.resolveDidKey && resolvedFromCache) {
        const refreshed = await resolveDidKeyCached(claims.iss, {
            kv: opts.kv,
            fetchImpl: opts.fetchImpl ?? fetch,
            nowMs: nowSec * 1000,
            forceRefresh: true,
        });
        if (refreshed.ok && refreshed.didKey && refreshed.didKey !== didKey) {
            try {
                validSig = await verifySignature(refreshed.didKey, signingInput, sigBytes);
            } catch {
                validSig = false;
            }
        }
    }
    if (!validSig) {
        return { ok: false, reason: 'bad-signature' };
    }

    // Claims checks (post-signature).
    if (claims.aud !== opts.expectedAudience) {
        return { ok: false, reason: 'audience-mismatch' };
    }
    if (opts.expectedLxm !== undefined && claims.lxm !== opts.expectedLxm) {
        return { ok: false, reason: 'lxm-mismatch' };
    }

    if (claims.exp + CLOCK_SKEW_SEC < nowSec) {
        return { ok: false, reason: 'expired' };
    }
    if (claims.iat !== undefined) {
        if (claims.iat - CLOCK_SKEW_SEC > nowSec) {
            return { ok: false, reason: 'not-yet-valid' };
        }
        if (claims.exp - claims.iat > MAX_LIFETIME_SEC) {
            return { ok: false, reason: 'lifetime-too-long' };
        }
    } else if (claims.exp - nowSec > MAX_LIFETIME_SEC + CLOCK_SKEW_SEC) {
        return { ok: false, reason: 'lifetime-too-long' };
    }

    return { ok: true, iss: claims.iss, claims };
}
