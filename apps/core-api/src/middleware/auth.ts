// Loaded first on purpose: since hono 5.0.6 `hono/secure-headers` augments
// `ContextVariableMap` in another module, and TypeScript only merges ours with it
// when that augmentation is seen before the `declare module 'hono'` below.
import type {} from 'hono/secure-headers';
import type { MiddlewareHandler } from 'hono';
import { ServiceError } from 'shared/errors';
import { type PinCacheKV } from '../lib/app-did.js';
import {
    requestLxm,
    verifyAtprotoServiceAuth,
} from '../lib/atproto-service-auth.js';
import { isAllowedAppDid } from '../lib/allowed-apps.js';
import { serviceDid } from '../lib/app-config.js';
import { servicesFor } from '../composition.js';
import { logger } from '../lib/logger.js';

/**
 * ATProto-native auth middleware.
 *
 * Every authenticated application caller presents a short-lived ES256/ES256K
 * AT Protocol inter-service JWT in `Authorization: Bearer <jwt>` signed by the
 * `#atproto` key published in its DID document (`iss` = app DID, `aud` = this
 * deployment's service DID, `lxm` = XRPC NSID).
 *
 * Three middleware variants:
 *   - `requireAllowedDid()` — verifies the JWT and checks `iss` is in
 *     `ANTIPHONY_ALLOWED_APP_DIDS`. Used by `dev.antiphony.tenant.register` so
 *     an allowlisted application can register itself before calling data routes.
 *   - `requireServiceToken()` — verifies the JWT, checks `iss` is allowlisted
 *     AND registered in the `tenants` table. Attaches `originAppId = iss` and
 *     optional `viewerUid` from `X-Antiphony-Acting-Actor`.
 *   - `requireAuth()` — same as `requireServiceToken()`, plus requires
 *     `X-Antiphony-Acting-Actor` (401 if absent).
 */

declare module 'hono' {
    interface ContextVariableMap {
        /** Acting user's id (app-asserted actor), or null when anonymous. */
        viewerUid: string | null;
        /** Tenancy key derived from the verified app DID (`iss`), or null when anonymous. */
        originAppId: string | null;
        /** App-asserted AT Protocol DID of the acting user, or null. */
        actingActorDid: string | null;
        /** Verified ATProto inter-service JWT issuer DID (`iss`), or null. */
        serviceAuthIss: string | null;
    }
}

/** Header carrying the app-asserted acting user id (service path). */
export const ACTING_ACTOR_HEADER = 'x-antiphony-acting-actor';
/** Header carrying the app-asserted acting user DID (service path, optional). */
export const ACTING_ACTOR_DID_HEADER = 'x-antiphony-acting-actor-did';

/** Short isolate-local cache of registered tenant DIDs so warm requests skip a DB read. */
const REGISTERED_CACHE_TTL_MS = 60_000;
const registeredTenantCache = new Map<string, number>();

/** Mark a DID as registered in the isolate cache (called on `tenant.register` and in tests). */
export function markTenantRegistered(did: string, nowMs: number = Date.now()): void {
    registeredTenantCache.set(did, nowMs);
}

/** Test hook: clear the isolate-local registered-tenant cache. */
export function resetRegisteredTenantCache(): void {
    registeredTenantCache.clear();
}

function extractBearer(authHeader: string | undefined): string | null {
    if (!authHeader) return null;
    const prefix = 'Bearer ';
    if (!authHeader.startsWith(prefix)) return null;
    const token = authHeader.slice(prefix.length).trim();
    return token || null;
}

function setAnonymous(c: Parameters<MiddlewareHandler>[0]): void {
    c.set('viewerUid', null);
    c.set('originAppId', null);
    c.set('actingActorDid', null);
    c.set('serviceAuthIss', null);
}

async function verifyCallerJwt(
    c: Parameters<MiddlewareHandler>[0],
    token: string,
    opts: { lxm?: string; allowlistedOnly?: boolean } = {},
): Promise<{ ok: true; iss: string } | { ok: false; reason: string }> {
    const env = c.env as Record<string, unknown> | undefined;
    const expectedLxm = opts.lxm ?? requestLxm(c.req.path);
    if (!expectedLxm) {
        return { ok: false, reason: 'lxm-mismatch' };
    }

    const replayGuard = servicesFor(env)?.replayGuard;
    const result = await verifyAtprotoServiceAuth(token, {
        expectedAudience: serviceDid(),
        expectedLxm,
        ...(opts.allowlistedOnly ? { isAllowedIssuer: isAllowedAppDid } : {}),
        kv: env?.PIN_CACHE as PinCacheKV | undefined,
        ...(replayGuard ? { replayGuard } : {}),
    });
    if (!result.ok) {
        return { ok: false, reason: result.reason };
    }
    return { ok: true, iss: result.iss };
}

async function isTenantRegistered(
    c: Parameters<MiddlewareHandler>[0],
    did: string,
): Promise<boolean> {
    const cachedAt = registeredTenantCache.get(did);
    const now = Date.now();
    if (cachedAt !== undefined && now - cachedAt < REGISTERED_CACHE_TTL_MS) {
        return true;
    }
    const env = c.env as Record<string, unknown> | undefined;
    const found = await servicesFor(env).tenantService.find(did);
    if (found) {
        registeredTenantCache.set(did, now);
        return true;
    }
    return false;
}

function attachTenantContext(c: Parameters<MiddlewareHandler>[0], iss: string): void {
    const actor = c.req.header(ACTING_ACTOR_HEADER)?.trim() || null;
    const did = c.req.header(ACTING_ACTOR_DID_HEADER)?.trim() || null;
    c.set('viewerUid', actor);
    c.set('originAppId', iss);
    c.set('actingActorDid', actor ? did : null);
    c.set('serviceAuthIss', iss);
}

async function authenticateTenant(
    c: Parameters<MiddlewareHandler>[0],
    opts: { requireRegistered: boolean },
): Promise<void> {
    const token = extractBearer(c.req.header('authorization'));
    if (!token) {
        setAnonymous(c);
        throw new ServiceError('Authentication required', 401);
    }

    // The allowlist is applied inside, BEFORE the issuer's key is fetched: the DID in
    // an unverified token is an address of the sender's choosing.
    const verified = await verifyCallerJwt(c, token, { allowlistedOnly: true });
    if (!verified.ok) {
        setAnonymous(c);
        logger.warn(
            { requestId: c.get('requestId'), reason: verified.reason },
            '[auth] rejected ATProto service-auth JWT',
        );
        if (verified.reason === 'issuer-not-allowed') {
            throw new ServiceError('Application DID is not allowed on this deployment', 403);
        }
        throw new ServiceError('Invalid authentication token', 401);
    }

    if (opts.requireRegistered && !(await isTenantRegistered(c, verified.iss))) {
        setAnonymous(c);
        throw new ServiceError(
            'Application DID is not registered; call dev.antiphony.tenant.register first',
            403,
        );
    }

    attachTenantContext(c, verified.iss);
}

/**
 * Require a valid ATProto service-auth JWT from an allowlisted application DID,
 * without requiring an existing `tenants` row. Used for `dev.antiphony.tenant.register`.
 */
export const requireAllowedDid = (): MiddlewareHandler => {
    return async (c, next) => {
        await authenticateTenant(c, { requireRegistered: false });
        return next();
    };
};

/**
 * Require a valid ATProto service-auth JWT from an allowlisted AND registered
 * application DID, without requiring an acting actor.
 */
export const requireServiceToken = (): MiddlewareHandler => {
    return async (c, next) => {
        await authenticateTenant(c, { requireRegistered: true });
        return next();
    };
};

/**
 * Require a valid ATProto service-auth JWT from an allowlisted AND registered
 * application DID, PLUS an `X-Antiphony-Acting-Actor` assertion.
 */
export const requireAuth = (): MiddlewareHandler => {
    return async (c, next) => {
        await authenticateTenant(c, { requireRegistered: true });
        if (!c.get('viewerUid')) {
            throw new ServiceError(
                'X-Antiphony-Acting-Actor header required for this endpoint',
                401,
            );
        }
        return next();
    };
};

/**
 * Three-tier auth for public-capable XRPC read methods (`getPost`, `getThread`;
 * specs/xrpc-surface.md D-2):
 *
 *   1. **No `Authorization` header** → anonymous public caller (`originAppId = null`,
 *      `serviceAuthIss = null`). The handler serves flat (non-space) posts only.
 *   2. **Registered tenant ATProto JWT** (`iss` allowlisted & registered) → full
 *      tenant context (`originAppId = iss`), can read tenant spaces.
 *   3. **External ATProto inter-service JWT** → verified against `iss`'s `#atproto`
 *      key, `aud = serviceDid()`, and `lxm = expectedLxm`. Sets `serviceAuthIss = iss`
 *      and serves flat posts only.
 *
 * A malformed or invalid `Authorization` header ALWAYS 401s — never silently
 * downgrades a bad credential to anonymous.
 */
export const optionalTenantOrServiceAuth = (expectedLxm: string): MiddlewareHandler => {
    return async (c, next) => {
        const authHeader = c.req.header('authorization');
        if (!authHeader) {
            setAnonymous(c);
            return next();
        }

        const token = extractBearer(authHeader);
        if (!token) {
            setAnonymous(c);
            throw new ServiceError('Authentication required', 401);
        }

        const verified = await verifyCallerJwt(c, token, { lxm: expectedLxm });
        if (!verified.ok) {
            setAnonymous(c);
            logger.warn(
                { requestId: c.get('requestId'), lxm: expectedLxm, reason: verified.reason },
                '[atproto-service-auth] rejected bearer token',
            );
            throw new ServiceError('Invalid authentication token', 401);
        }

        if (isAllowedAppDid(verified.iss) && (await isTenantRegistered(c, verified.iss))) {
            attachTenantContext(c, verified.iss);
            return next();
        }

        setAnonymous(c);
        c.set('serviceAuthIss', verified.iss);
        return next();
    };
};
