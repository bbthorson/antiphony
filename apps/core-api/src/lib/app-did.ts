import { isValidDid } from '@atproto/syntax';
import { logger } from './logger.js';

/**
 * DID helpers for Antiphony.
 *
 * With ATProto-native registration, each tenant's `originAppId` IS its app
 * DID (`did:web:...` or `did:plc:...`), so `getAppDid(originAppId)` simply
 * validates and returns it directly — no `ANTIPHONY_APP_DIDS` pin map or
 * `ANTIPHONY_APP_DID_DOC_HASHES` drift baseline is needed.
 *
 * `validateAppDid`, `ensureDidCustody`, and `revalidateRegisteredDids` remain
 * for additional DIDs registered under `/api/v1/dids` (`tenant_dids`), where
 * the DID document must name this deployment as `#atproto_space_host`.
 */

const DID_FETCH_TIMEOUT_MS = 5000;
const PIN_FRESH_MS = 60 * 60 * 1000;
const PIN_STALE_TOLERANCE_MS = 24 * 60 * 60 * 1000;
const PIN_RETRY_BACKOFF_MS = 60 * 1000;
const PIN_404_GRACE_MS = 5 * 60 * 1000;

export const DEFAULT_PLC_DIRECTORY_URL = 'https://plc.directory';
const DID_PLC_RE = /^did:plc:[a-z2-7]{24}$/;

/**
 * The `at://` authority DID for a tenant. Under ATProto-native registration,
 * `originAppId` IS the tenant's DID.
 */
export function getAppDid(originAppId: string): string {
    if (!isValidDid(originAppId)) {
        throw new Error(`[app-did] tenant identifier is not a valid DID: "${originAppId}"`);
    }
    return originAppId;
}

function escapesHostOrPath(s: string): boolean {
    return s.includes('/') || s.includes('\\') || s.includes('?') || s.includes('#') || s.includes('@');
}

export function didWebToUrl(did: string): string | null {
    const DID_WEB = 'did:web:';
    if (!did.startsWith(DID_WEB)) return null;
    const idParts = did.slice(DID_WEB.length).split(':');
    if (!idParts[0]) return null;
    try {
        const host = decodeURIComponent(idParts[0]);
        const pathParts = idParts.slice(1).map(decodeURIComponent);
        if (escapesHostOrPath(host) || pathParts.some(escapesHostOrPath)) return null;
        const path = pathParts.length > 0 ? `/${pathParts.join('/')}/did.json` : '/.well-known/did.json';
        return `https://${host}${path}`;
    } catch {
        return null;
    }
}

export function didPlcToUrl(did: string, directory: string = DEFAULT_PLC_DIRECTORY_URL): string | null {
    if (!DID_PLC_RE.test(did)) return null;
    return `${directory.replace(/\/+$/, '')}/${did}`;
}

interface DidService {
    id?: string;
    type?: string;
    serviceEndpoint?: unknown;
}

export type CustodyServiceKind = 'space-host';

export interface CustodyService {
    endpoint: string;
    kind: CustodyServiceKind;
}

/**
 * Pull the `#atproto_space_host` custody service endpoint from a DID document.
 */
export function custodyService(doc: unknown): CustodyService | null {
    const services = (doc as { service?: DidService[] })?.service;
    if (!Array.isArray(services)) return null;

    for (const svc of services) {
        if (!svc || typeof svc !== 'object') continue;
        if (
            typeof svc.id === 'string' &&
            svc.id.endsWith('#atproto_space_host') &&
            typeof svc.serviceEndpoint === 'string'
        ) {
            return { endpoint: svc.serviceEndpoint, kind: 'space-host' };
        }
    }
    return null;
}

export type AppDidFailureKind = 'disproof' | 'unreachable';

export type AppDidValidation =
    | { ok: true; did: string; custody: CustodyService; document: unknown }
    | { ok: false; did: string; reason: string; kind: AppDidFailureKind };

function classifyStatus(status: number): AppDidFailureKind {
    return status === 404 || status === 410 ? 'disproof' : 'unreachable';
}

export interface ValidateAppDidOptions {
    expectedPdsHost?: string;
    fetchImpl?: typeof fetch;
    plcDirectoryUrl?: string;
}

export async function validateAppDid(
    did: string,
    opts: ValidateAppDidOptions = {},
): Promise<AppDidValidation> {
    let url: string | null;
    if (did.startsWith('did:web:')) {
        url = didWebToUrl(did);
    } else if (did.startsWith('did:plc:')) {
        url = didPlcToUrl(did, opts.plcDirectoryUrl);
    } else {
        return { ok: false, did, reason: 'unsupported-did-method', kind: 'disproof' };
    }
    if (!url) return { ok: false, did, reason: 'malformed-did', kind: 'disproof' };
    const doFetch = opts.fetchImpl ?? fetch;
    let doc: unknown;
    try {
        const res = await doFetch(url, {
            redirect: 'manual',
            signal: AbortSignal.timeout(DID_FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
            return {
                ok: false,
                did,
                reason: `did-doc-http-${res.status}`,
                kind: classifyStatus(res.status),
            };
        }
        doc = await res.json();
    } catch (err) {
        return {
            ok: false,
            did,
            reason: `did-doc-fetch-failed: ${(err as Error).message}`,
            kind: 'unreachable',
        };
    }
    if ((doc as { id?: string })?.id !== did) {
        return { ok: false, did, reason: 'did-doc-id-mismatch', kind: 'disproof' };
    }
    const custody = custodyService(doc);
    if (!custody) {
        return { ok: false, did, reason: 'no-custody-service-endpoint', kind: 'disproof' };
    }
    if (opts.expectedPdsHost) {
        let host: string;
        try {
            host = new URL(custody.endpoint).host;
        } catch {
            return { ok: false, did, reason: 'custody-endpoint-unparseable', kind: 'disproof' };
        }
        if (host !== opts.expectedPdsHost) {
            return {
                ok: false,
                did,
                reason: `custody-endpoint-host-mismatch: ${host} != ${opts.expectedPdsHost} (via ${custody.kind})`,
                kind: 'disproof',
            };
        }
    }
    return { ok: true, did, custody, document: doc };
}

export interface PinCacheKV {
    get(key: string, type: 'json'): Promise<unknown | null>;
    put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
    delete(key: string): Promise<void>;
}

export interface EnsurePinOptions {
    expectedPdsHost?: string;
    plcDirectoryUrl?: string;
    kv?: PinCacheKV;
    fetchImpl?: typeof fetch;
    now?: () => number;
}

interface CustodyProofEntry {
    did: string;
    custody: CustodyService;
    document: unknown;
    validatedAt: number;
    retryNotBefore?: number;
}

const validatedDids = new Map<string, CustodyProofEntry>();

async function readKvEntry(kv: PinCacheKV, key: string, did: string): Promise<CustodyProofEntry | null> {
    try {
        const raw = (await kv.get(key, 'json')) as CustodyProofEntry | null;
        return raw && typeof raw.validatedAt === 'number' ? raw : null;
    } catch (err) {
        logger.warn({ err, did }, '[app-did] custody cache read failed; resolving directly');
        return null;
    }
}

async function writeKvEntry(kv: PinCacheKV, key: string, entry: CustodyProofEntry): Promise<void> {
    try {
        await kv.put(key, JSON.stringify(entry), {
            expirationTtl: Math.floor(PIN_STALE_TOLERANCE_MS / 1000),
        });
    } catch (err) {
        logger.warn({ err, did: entry.did }, '[app-did] custody cache write failed');
    }
}

export async function ensureDidCustody(did: string, opts: EnsurePinOptions = {}): Promise<void> {
    if (!opts.expectedPdsHost) {
        throw new Error(`[app-did] cannot prove custody for ${did}: no ANTIPHONY_PDS_HOST`);
    }
    const now = opts.now?.() ?? Date.now();
    const key = `did:${did}`;
    const local = validatedDids.get(did);
    if (local && local.did === did && now - local.validatedAt < PIN_FRESH_MS) return;
    if (local && local.did === did && local.retryNotBefore !== undefined && now < local.retryNotBefore) return;

    if (!local && opts.kv) {
        const cached = await readKvEntry(opts.kv, key, did);
        if (cached && cached.did === did && now - cached.validatedAt < PIN_FRESH_MS) {
            validatedDids.set(did, cached);
            return;
        }
    }

    const result = await validateAppDid(did, {
        expectedPdsHost: opts.expectedPdsHost,
        fetchImpl: opts.fetchImpl,
        plcDirectoryUrl: opts.plcDirectoryUrl,
    });

    if (result.ok) {
        const entry: CustodyProofEntry = {
            did: result.did,
            custody: result.custody,
            document: result.document,
            validatedAt: now,
        };
        validatedDids.set(did, entry);
        if (opts.kv) await writeKvEntry(opts.kv, key, entry);
        return;
    }

    const lastGood = (local?.did === did ? local : undefined) ?? (opts.kv ? await readKvEntry(opts.kv, key, did) : null);

    if (result.kind === 'disproof') {
        const is404 = result.reason === 'did-doc-http-404';
        if (is404 && lastGood && lastGood.did === did && now - lastGood.validatedAt < PIN_FRESH_MS + PIN_404_GRACE_MS) {
            validatedDids.set(did, { ...lastGood, retryNotBefore: now + PIN_RETRY_BACKOFF_MS });
            return;
        }
        validatedDids.delete(did);
        if (opts.kv) await opts.kv.delete(key).catch(() => undefined);
        throw new Error(`[app-did] custody validation failed for ${did}: ${result.reason}`);
    }

    if (lastGood && lastGood.did === did && now - lastGood.validatedAt < PIN_STALE_TOLERANCE_MS) {
        validatedDids.set(did, { ...lastGood, retryNotBefore: now + PIN_RETRY_BACKOFF_MS });
        return;
    }

    throw new Error(`[app-did] cannot prove custody for ${did}: ${result.reason}`);
}

export function resetDidCustodyCache(): void {
    validatedDids.clear();
}

export interface RegisteredDidFailure {
    did: string;
    originAppId: string;
    reason: string;
    kind: AppDidFailureKind;
}

export async function revalidateRegisteredDids(
    dids: readonly { did: string; originAppId: string }[],
    opts: EnsurePinOptions = {},
): Promise<RegisteredDidFailure[]> {
    if (!opts.expectedPdsHost) {
        throw new Error('[app-did] cannot revalidate registered DIDs: no ANTIPHONY_PDS_HOST');
    }
    const failures: RegisteredDidFailure[] = [];
    for (const { did, originAppId } of dids) {
        const result = await validateAppDid(did, {
            expectedPdsHost: opts.expectedPdsHost,
            fetchImpl: opts.fetchImpl,
            plcDirectoryUrl: opts.plcDirectoryUrl,
        });
        const key = `did:${did}`;
        if (result.ok) {
            const entry: CustodyProofEntry = {
                did: result.did,
                custody: result.custody,
                document: result.document,
                validatedAt: opts.now?.() ?? Date.now(),
            };
            validatedDids.set(did, entry);
            if (opts.kv) await writeKvEntry(opts.kv, key, entry);
            continue;
        }
        failures.push({ did, originAppId, reason: result.reason, kind: result.kind });
        if (result.kind === 'disproof') {
            validatedDids.delete(did);
            if (opts.kv) await opts.kv.delete(key).catch(() => undefined);
        }
    }
    return failures;
}
