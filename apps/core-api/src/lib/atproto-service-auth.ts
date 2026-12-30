import {
    PostgresReplayGuard,
    requestLxm,
    resetDidKeyCache,
    seedDidKeyCache,
    verifyServiceAuth,
    type AuthStore,
    type ReplayGuard,
    type ServiceAuthClaims,
    type ServiceAuthFailure,
    type VerifyServiceAuthOptions,
} from '@phonicfactory/atproto-cf-auth/service-auth';
import type { SqlClient } from '../ports/sql-client.js';
import type { PinCacheKV } from './app-did.js';
import { logger } from './logger.js';

/**
 * Thin Antiphony adapter over `@phonicfactory/atproto-cf-auth/service-auth`.
 *
 * Imports strictly from the `/service-auth` subpath (never `/server`) so OAuth
 * dependencies stay out of the Worker bundle and `PIN_CACHE` keeps its
 * unprefixed `didkey:<did>` keys.
 */

export { requestLxm, resetDidKeyCache, seedDidKeyCache };
export type { ReplayGuard };

export type AtprotoServiceAuthFailure = ServiceAuthFailure;
export type AtprotoServiceAuthClaims = ServiceAuthClaims;

export type AtprotoServiceAuthResult =
    | { ok: true; iss: string; claims: AtprotoServiceAuthClaims }
    | { ok: false; reason: AtprotoServiceAuthFailure };

export interface VerifyAtprotoServiceAuthOptions extends Omit<VerifyServiceAuthOptions, 'store'> {
    /** Shared KV namespace (`PIN_CACHE`) for caching resolved DID keys across isolates. */
    kv?: PinCacheKV;
    /** Optional direct `AuthStore` override for cross-isolate DID key caching. */
    store?: AuthStore;
}

/**
 * Adapt `PinCacheKV` (`get(key, 'json')`) to `AuthStore` without a prefix so
 * existing `didkey:<did>` entries in `PIN_CACHE` remain readable.
 */
function pinCacheStore(kv: PinCacheKV): AuthStore {
    return {
        async get(key) {
            const value = await kv.get(key, 'json');
            if (value === null || value === undefined) return undefined;
            return typeof value === 'string' ? value : JSON.stringify(value);
        },
        async set(key, value, ttlSeconds) {
            // Cloudflare KV requires expirationTtl >= 60 seconds.
            await kv.put(key, value, { expirationTtl: Math.max(60, Math.ceil(ttlSeconds)) });
        },
        async delete(key) {
            await kv.delete(key);
        },
    };
}

/**
 * Build an atomic Postgres replay guard over `seen_tokens`
 * (`migrations/0016_seen_tokens.sql`, swept hourly by `antiphony_sweep_expired()`).
 */
export function createPostgresReplayGuard(sql: SqlClient): ReplayGuard {
    return new PostgresReplayGuard(
        async (text, params) => {
            try {
                return await sql.query(text, params);
            } catch (err) {
                logger.warn({ err }, '[atproto-service-auth] replay guard query failed');
                throw err;
            }
        },
        { createTable: false },
    );
}

/**
 * Verify an AT Protocol inter-service authentication JWT using
 * `@phonicfactory/atproto-cf-auth/service-auth`.
 */
export async function verifyAtprotoServiceAuth(
    token: string,
    opts: VerifyAtprotoServiceAuthOptions,
): Promise<AtprotoServiceAuthResult> {
    const { kv, store, ...rest } = opts;
    const resolvedStore = store ?? (kv ? pinCacheStore(kv) : undefined);
    return verifyServiceAuth(token, {
        ...rest,
        ...(resolvedStore !== undefined ? { store: resolvedStore } : {}),
    });
}
