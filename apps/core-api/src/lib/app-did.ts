import { isValidDid } from '@atproto/syntax';
import { logger } from './logger.js';
import { didDocumentHash, documentAcknowledgement, type DocumentAcknowledgement } from './did-document-hash.js';

/**
 * Per-tenant app-DID registry — the "pinning layer" from
 * `specs/atproto-authority-model.md`. Each tenant (`originAppId`) is pinned to
 * an **app DID** that is the `at://` authority for every record it writes
 * (`at://{appDid}/{collection}/{rkey}`).
 *
 * Two deliberately separate halves, joined by a boot-time snapshot:
 *  - **The pin (sync):** parse `ANTIPHONY_APP_DIDS` (`appId:did,appId2:did2`)
 *    into an opaque `originAppId → did` map. The DID is stored and returned
 *    verbatim — nothing downstream re-derives it from a domain.
 *  - **Validation (async, off the hot path):** resolve the DID document
 *    (`did:web` from its domain, `did:plc` from the PLC directory),
 *    require a custody service endpoint pointing at Antiphony —
 *    `#atproto_space_host`, or legacy `#atproto_pds` — and snapshot it. Run at
 *    boot / onboarding, never per request.
 *
 * The connective tissue is `validateAllPins()`: at boot it validates every
 * configured pin, **fails the process closed** on any failure, and caches the
 * validated snapshot in memory. `getAppDid()` — the sync hot-path accessor —
 * serves *only* from that snapshot, so a DID whose custody claim we never
 * proved can never reach an `at://` uri. Parsing without validating is
 * deliberately not exposed: the raw pin is an input to validation, not a value
 * callers can serve.
 *
 * Mirrors `service-auth.ts`: lazy parse, cached on the raw env value,
 * fail-closed per entry. A tenant-registry collection is the eventual upgrade
 * path; this module is the swap point.
 */

let cachedPins: Map<string, string> | null = null;
let cachedRaw: string | undefined;

/**
 * Parse `ANTIPHONY_APP_DIDS` into an `originAppId → did` map. Split on the
 * FIRST colon only — the DID itself contains colons (`did:web:example.com:path`),
 * so the app id is the head and the DID is the remainder. Malformed or
 * non-DID entries are dropped with an error log (fail-closed for that tenant).
 * Cached on the raw string so the hot path pays no re-parse.
 */
export function parseAppDids(raw: string | undefined = process.env.ANTIPHONY_APP_DIDS): Map<string, string> {
    if (raw === cachedRaw && cachedPins !== null) return cachedPins;
    cachedRaw = raw;
    cachedPins = parseAppDidsUncached(raw);
    return cachedPins;
}

function parseAppDidsUncached(raw: string | undefined): Map<string, string> {
    const pins = new Map<string, string>();
    if (!raw || !raw.trim()) return pins;
    for (const entry of raw.split(',')) {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        const sep = trimmed.indexOf(':');
        const appId = sep > 0 ? trimmed.slice(0, sep).trim() : '';
        const did = sep > 0 ? trimmed.slice(sep + 1).trim() : '';
        if (!appId || !did) {
            logger.error({ entry: trimmed.slice(0, 24) }, '[app-did] malformed ANTIPHONY_APP_DIDS entry; ignoring');
            continue;
        }
        // Gate the pinned authority with the reference DID syntax validator, not
        // just a `did:` prefix — a syntactically bad DID fails closed here with a
        // clear reason, before it ever reaches did:web resolution.
        if (!isValidDid(did)) {
            logger.error({ appId }, '[app-did] app authority is not a valid DID; ignoring entry');
            continue;
        }
        pins.set(appId, did);
    }
    return pins;
}

// --- Validation (async, off the hot path) ----------------------------------

/** Time-box each DID-document resolve so a hanging endpoint can't block the boot gate. */
const DID_FETCH_TIMEOUT_MS = 5000;

/** True if a decoded DID segment smuggles a char that would escape the host/path. */
function escapesHostOrPath(s: string): boolean {
    return s.includes('/') || s.includes('\\') || s.includes('?') || s.includes('#') || s.includes('@');
}

/**
 * Derive the `did:web` document URL:
 *   `did:web:host`        → `https://host/.well-known/did.json`
 *   `did:web:host:a:b`    → `https://host/a/b/did.json`
 * Percent-encoded colons in the host (`did:web:localhost%3A8080`) are decoded.
 * Returns `null` for a non-`did:web` DID, malformed percent-encoding, or a
 * decoded segment that would escape the host/path (`/`, `\`, `?`, `#`, `@`).
 */
export function didWebToUrl(did: string): string | null {
    const DID_WEB = 'did:web:';
    if (!did.startsWith(DID_WEB)) return null;
    const idParts = did.slice(DID_WEB.length).split(':');
    if (!idParts[0]) return null;
    // decodeURIComponent throws (URIError) on malformed percent-encoding; a bad
    // DID must fail closed as "unresolvable", never crash a caller or the boot gate.
    try {
        const host = decodeURIComponent(idParts[0]);
        const pathParts = idParts.slice(1).map(decodeURIComponent);
        // A smuggled `/`, `\`, `?`, `#`, or `@` (userinfo) would point the fetch
        // somewhere other than the DID's own host — reject it.
        if (escapesHostOrPath(host) || pathParts.some(escapesHostOrPath)) return null;
        const path = pathParts.length > 0 ? `/${pathParts.join('/')}/did.json` : '/.well-known/did.json';
        return `https://${host}${path}`;
    } catch {
        return null;
    }
}

interface DidService {
    id?: string;
    type?: string;
    serviceEndpoint?: unknown;
}

/** Which kind of service entry proved custody. */
export type CustodyServiceKind = 'space-host' | 'pds';

/** The endpoint a tenant names as the host of its data, and which entry said so. */
export interface CustodyService {
    endpoint: string;
    kind: CustodyServiceKind;
}

/**
 * Pull the service endpoint a tenant's DID document names as the host of its
 * data — the "custody claim is true" check from the pinning contract.
 *
 * ## Two accepted entries, and why
 *
 * `AtprotoPersonalDataServer` is a promise to serve `com.atproto.repo.*` and
 * `com.atproto.sync.*` over signed MST commits and emit to the firehose.
 * Antiphony does none of that — probed against the live service, every one of
 * those routes 404s — so a tenant naming us as their PDS publishes something
 * false, in the one document the rest of the network is invited to resolve.
 * And they could not stop, because this gate required the claim in order to
 * deploy. That is the defect issue #115 reported: the gate trapped tenants into
 * a false statement that had nothing to do with whether it was accurate.
 *
 * `#atproto_space_host` — from atproto's permissioned-data work — names the
 * host serving a space authority's repos. That describes what Antiphony
 * actually is (custody and processing, no public sync surface), so a tenant can
 * now say something true and still pass.
 *
 * ## Precedence is the protocol's own
 *
 * atproto resolves a space host by reading `#atproto_space_host` and **falling
 * back to `#atproto_pds` when it is absent**. This mirrors that, rather than
 * taking whichever entry appears first: a document carrying both is migrating,
 * and the space-host entry is the one that states the intent.
 *
 * `#atproto_pds` stays accepted so no tenant breaks in transit. It should leave
 * this set once tenants have migrated.
 *
 * Matching on `id` fragment for the space host: the proposal specifies the
 * entry by id, and does not pin a `type` string the way `AtprotoPersonalDataServer`
 * is pinned — so there is nothing reliable to match a type against yet.
 */
export function custodyService(doc: unknown): CustodyService | null {
    const services = (doc as { service?: DidService[] })?.service;
    if (!Array.isArray(services)) return null;

    const find = (pred: (svc: DidService) => boolean): string | null => {
        for (const svc of services) {
            // A malformed doc may carry null / non-object entries — skip, don't crash.
            if (!svc || typeof svc !== 'object') continue;
            if (pred(svc) && typeof svc.serviceEndpoint === 'string') return svc.serviceEndpoint;
        }
        return null;
    };

    const spaceHost = find((svc) => typeof svc.id === 'string' && svc.id.endsWith('#atproto_space_host'));
    if (spaceHost) return { endpoint: spaceHost, kind: 'space-host' };

    const pds = find(
        (svc) =>
            svc.type === 'AtprotoPersonalDataServer' ||
            (typeof svc.id === 'string' && svc.id.endsWith('#atproto_pds')),
    );
    return pds ? { endpoint: pds, kind: 'pds' } : null;
}

/**
 * Why a validation failed, and it is the load-bearing distinction in the whole
 * module.
 *
 *   - **`disproof`** — we reached the DID document and it does not say what the
 *     pin claims. The custody claim is FALSE. Fail closed immediately and evict
 *     any cached answer, because a cached "yes" is now known to be wrong.
 *   - **`unreachable`** — we could not get an answer. This is absence of
 *     evidence, not evidence of absence, and treating it as disproof is what
 *     turns a brief `did:web` outage into an outage of ours. Serve the
 *     last-known-good within a staleness bound instead.
 *
 * The deploy workflow already complains about exactly this conflation: "A
 * deploy can therefore fail for a reason that has nothing to do with this
 * commit — a did:web host being briefly unreachable is enough."
 */
export type AppDidFailureKind = 'disproof' | 'unreachable';

export type AppDidValidation =
    | { ok: true; did: string; custody: CustodyService; document: unknown; documentHash: string }
    | { ok: false; did: string; reason: string; kind: AppDidFailureKind };

/**
 * Classify an HTTP status on the DID document fetch.
 *
 * **404/410 is disproof**: the server answered, definitively, that there is no
 * document at the address the DID names. That is a real answer about the DID.
 *
 * **Every other non-2xx is unreachable**, including 401/403/429. Those are
 * refusals to answer rather than answers — a rate limiter or a WAF in front of
 * the DID host tells us nothing about custody, and failing closed on one would
 * hand any intermediary the ability to take a tenant offline. 5xx likewise.
 */
function classifyHttpStatus(status: number): AppDidFailureKind {
    return status === 404 || status === 410 ? 'disproof' : 'unreachable';
}

/** The public PLC directory. Overridable per call for tests and a future mirror. */
export const DEFAULT_PLC_DIRECTORY_URL = 'https://plc.directory';

/** `did:plc:` + 24 chars of lowercase base32 — the only shape the method mints. */
const DID_PLC_RE = /^did:plc:[a-z2-7]{24}$/;

/**
 * The document URL for a `did:plc`: `{directory}/{did}`. Returns `null` for a
 * DID that is not a well-formed `did:plc`, so a crafted identifier can never
 * steer the request path — the same guarantee `didWebToUrl` gives for hosts.
 */
export function didPlcToUrl(did: string, directory: string = DEFAULT_PLC_DIRECTORY_URL): string | null {
    if (!DID_PLC_RE.test(did)) return null;
    return `${directory.replace(/\/+$/, '')}/${did}`;
}

/**
 * Classify an HTTP status from the PLC directory. Same shape as the `did:web`
 * rule, with the directory's own vocabulary: **404** (no such DID) and **410**
 * (tombstoned by its rotation keys) are answers about the DID, so disproof.
 * Anything else is `plc.directory` not answering — and a third party's outage
 * must never become a failed deploy for every `did:plc` tenant.
 */
function classifyPlcStatus(status: number): AppDidFailureKind {
    return status === 404 || status === 410 ? 'disproof' : 'unreachable';
}

export interface ValidateAppDidOptions {
    expectedPdsHost?: string;
    fetchImpl?: typeof fetch;
    /** PLC directory base URL; defaults to `https://plc.directory`. */
    plcDirectoryUrl?: string;
}

/**
 * Resolve + validate an app DID against the four-point pinning contract:
 * fetch the DID document, confirm its `id`, require a custody service
 * endpoint, and — when an expected host is configured — require that endpoint
 * to point at Antiphony (the "custody claim is true" check). Returns the
 * document snapshot and its canonical hash on success. Off the hot path; call
 * at boot / onboarding.
 *
 * Drift is deliberately not judged here: whether a changed document should
 * fail, report or be refused as a keystore depends on the caller, so this
 * returns `documentHash` and leaves the comparison to them
 * (`did-document-hash.ts`).
 *
 * Method-dispatched only at the resolve step: `did:web` via its own domain,
 * `did:plc` via the PLC directory. Everything after the document is in hand is
 * method-blind — custody is a property of the document, not of how we got it.
 * See `specs/did-plc-and-multi-did-tenancy.md` §1.
 */
export async function validateAppDid(
    did: string,
    opts: ValidateAppDidOptions = {},
): Promise<AppDidValidation> {
    let url: string | null;
    let classify: (status: number) => AppDidFailureKind;
    if (did.startsWith('did:web:')) {
        url = didWebToUrl(did);
        classify = classifyHttpStatus;
    } else if (did.startsWith('did:plc:')) {
        url = didPlcToUrl(did, opts.plcDirectoryUrl);
        classify = classifyPlcStatus;
    } else {
        return { ok: false, did, reason: 'unsupported-did-method', kind: 'disproof' };
    }
    // A DID that cannot be turned into a URL at all is malformed, not offline.
    if (!url) return { ok: false, did, reason: 'malformed-did', kind: 'disproof' };
    const doFetch = opts.fetchImpl ?? fetch;
    let doc: unknown;
    try {
        // Time-box the resolve so a hanging DID host can't block a
        // caller; a timeout throws and is caught below as `unreachable`.
        const res = await doFetch(url, {
            redirect: 'manual',
            signal: AbortSignal.timeout(DID_FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
            return {
                ok: false,
                did,
                reason: `did-doc-http-${res.status}`,
                kind: classify(res.status),
            };
        }
        doc = await res.json();
    } catch (err) {
        // Network error, timeout, or a body that would not parse as JSON. The
        // last one is arguably malformed rather than absent, but in practice it
        // is what an intercepting proxy's HTML error page looks like — which is
        // an outage wearing a document's clothes, so it is treated as one.
        return {
            ok: false,
            did,
            reason: `did-doc-fetch-failed: ${(err as Error).message}`,
            kind: 'unreachable',
        };
    }
    // Everything below here read the real document. Any failure is the document
    // contradicting the pin, which is disproof.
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
    return { ok: true, did, custody, document: doc, documentHash: await didDocumentHash(doc) };
}

// --- Boot snapshot (the connective tissue) ----------------------------------

/** A pin that passed validation, with the resolved snapshot kept for diagnostics/drift. */
export interface ValidatedPin {
    originAppId: string;
    did: string;
    custody: CustodyService;
    document: unknown;
    /**
     * `sha256:<hex>` of the canonical `document` — what drift detection
     * compares against the acknowledged baseline (`did-document-hash.ts`).
     */
    documentHash: string;
    /**
     * When the custody proof was last actually obtained, in epoch millis.
     *
     * Deliberately NOT refreshed when a stale entry is served through an
     * outage. If serving stale bumped this, a permanently unreachable DID
     * document would be served forever — the staleness bound would keep
     * resetting and never expire, which is the opposite of what it is for.
     */
    validatedAt: number;
    /**
     * Epoch millis before which no re-resolution is attempted, set only after a
     * transient failure.
     *
     * Without it, an unreachable `did:web` host makes every request pay the
     * full 5s fetch timeout before being served from the stale snapshot — so
     * "the DID host is slow" becomes "our API is slow", which is most of the
     * damage the stale-tolerance was added to prevent. The spec's "retry on the
     * next request" is right about the intent and too eager about the rate.
     */
    retryNotBefore?: number;
}

/**
 * The validated snapshot. Populated wholesale by `validateAllPins()` at boot
 * under Node, and per tenant by `ensureTenantPin()` on Workers, which have no
 * boot phase. `null` until either has run — `getAppDid()` throws in that window
 * rather than serve an unvalidated pin, so a missed gate fails loud instead of
 * silently degrading to plain-env behavior.
 */
let validatedPins: Map<string, ValidatedPin> | null = null;

// --- Layered per-tenant validation (the Workers boot-gate replacement) -------

/**
 * How long a validated pin is served before it is rechecked.
 *
 * Worth being precise about what this replaces, because it reads like a
 * weakening and is not. The Cloud Run gate validates once at process start and
 * serves that answer for the life of the process — thirty days, if the process
 * lives thirty days. So the property it delivers is not "we have proven
 * custody", it is "we had proven custody at process start". A one-hour recheck
 * is *strictly stronger* than that on any long-lived instance.
 */
const PIN_FRESH_MS = 60 * 60 * 1000;

/**
 * How long a last-known-good pin may be served while the DID document is
 * unreachable.
 *
 * This is the bound on the `unreachable` branch, and it is what stops "absence
 * of evidence is not evidence of absence" from becoming "we never check again".
 * A day is long enough that no realistic `did:web` outage reaches it and short
 * enough that a genuinely abandoned DID stops being served.
 */
const PIN_STALE_TOLERANCE_MS = 24 * 60 * 60 * 1000;

/** Minimum gap between re-resolution attempts while serving a stale pin. */
const PIN_RETRY_BACKOFF_MS = 60 * 1000;

/**
 * How long a last-known-good pin may be served if a 404 is encountered,
 * absorbing transient web server restarts/deployments before evicting.
 */
const PIN_404_GRACE_MS = 5 * 60 * 1000;

/**
 * The slice of a Cloudflare KV namespace this module uses.
 *
 * Declared structurally rather than by importing `@cloudflare/workers-types`,
 * for the reasons `adapters/outbound/r2/bucket.ts` sets out. Absent under Node,
 * where the boot gate populates the isolate-local layer instead and there is
 * only one process to share between.
 */
export interface PinCacheKV {
    get(key: string, type: 'json'): Promise<unknown | null>;
    put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
    delete(key: string): Promise<void>;
}

export interface EnsurePinOptions {
    expectedPdsHost?: string;
    /** PLC directory base URL for `did:plc` pins; defaults to `https://plc.directory`. */
    plcDirectoryUrl?: string;
    /** Shared across isolates, so a cold one need not re-fetch what a warm one proved. */
    kv?: PinCacheKV;
    fetchImpl?: typeof fetch;
    /** Injectable clock, for tests. */
    now?: () => number;
}

const kvKey = (originAppId: string) => `pin:${originAppId}`;

/** What every cached custody proof carries, whoever it is about. */
type CustodyProofEntry = Omit<ValidatedPin, 'originAppId'>;

/** A KV round trip must never be the reason a request fails. */
async function readKvEntry<T extends CustodyProofEntry>(kv: PinCacheKV, key: string, log: Record<string, string>): Promise<T | null> {
    try {
        const raw = (await kv.get(key, 'json')) as T | null;
        // An entry written before `documentHash` existed is treated as a miss
        // rather than served without one: re-resolving costs one fetch, and a
        // pin with no hash would read as unacknowledged to everything after.
        return raw && typeof raw.validatedAt === 'number' && typeof raw.documentHash === 'string' ? raw : null;
    } catch (err) {
        logger.warn({ err, ...log }, '[app-did] pin cache read failed; resolving directly');
        return null;
    }
}

async function writeKvEntry(kv: PinCacheKV, key: string, entry: CustodyProofEntry, log: Record<string, string>): Promise<void> {
    try {
        await kv.put(key, JSON.stringify(entry), {
            // Expire on the STALENESS bound, not the freshness one. KV is the
            // last-known-good store; an entry past `PIN_FRESH_MS` is still
            // useful as the thing to fall back on when the DID host is down,
            // and evicting it at one hour would throw that away precisely when
            // it is needed.
            expirationTtl: Math.floor(PIN_STALE_TOLERANCE_MS / 1000),
        });
    } catch (err) {
        logger.warn({ err, ...log }, '[app-did] pin cache write failed');
    }
}

function writeKvPin(kv: PinCacheKV, pin: ValidatedPin): Promise<void> {
    return writeKvEntry(kv, kvKey(pin.originAppId), pin, { originAppId: pin.originAppId });
}

function remember(pin: ValidatedPin): void {
    validatedPins ??= new Map();
    validatedPins.set(pin.originAppId, pin);
}

/**
 * Where one custody proof is cached: the isolate-local slot, its KV key, and
 * how to build an entry from a fresh proof. Lets the app DID (keyed by tenant)
 * and a registered DID (keyed by DID) share one state machine.
 */
interface CustodySlot<T extends CustodyProofEntry> {
    /** Log context, and the subject named in error messages. */
    log: Record<string, string>;
    subject: string;
    kvKey: string;
    local(): T | undefined;
    remember(entry: T): void;
    forget(): void;
    entry(proof: CustodyProofEntry): T;
}

/**
 * Prove custody for one DID, from cache when possible: the shared core of
 * `ensureTenantPin` and `ensureDidCustody`. Three layers, cheapest first
 * (isolate-local, KV, resolve), with the freshness, staleness, 404-grace and
 * backoff rules documented on `ensureTenantPin`. Throws on failure.
 */
async function ensureCustody<T extends CustodyProofEntry>(slot: CustodySlot<T>, did: string, opts: EnsurePinOptions): Promise<void> {
    const now = opts.now?.() ?? Date.now();

    const local = slot.local();
    if (local && local.did === did && now - local.validatedAt < PIN_FRESH_MS) return;
    // Backing off after a transient failure. The entry is stale but within
    // tolerance (checked when the backoff was set), so serving it is the same
    // decision already made, just without re-paying the fetch timeout.
    if (local && local.did === did && local.retryNotBefore !== undefined && now < local.retryNotBefore) return;

    if (!local && opts.kv) {
        const cached = await readKvEntry<T>(opts.kv, slot.kvKey, slot.log);
        // `cached.did === did` guards the case that matters: the pin was
        // repointed in config since the cache was written, so the cached proof
        // is about a DID this deployment no longer claims.
        if (cached && cached.did === did && now - cached.validatedAt < PIN_FRESH_MS) {
            slot.remember(cached);
            return;
        }
    }

    const result = await validateAppDid(did, {
        expectedPdsHost: opts.expectedPdsHost,
        fetchImpl: opts.fetchImpl,
        plcDirectoryUrl: opts.plcDirectoryUrl,
    });

    if (result.ok) {
        const entry = slot.entry({
            did: result.did,
            custody: result.custody,
            document: result.document,
            documentHash: result.documentHash,
            validatedAt: now,
        });
        slot.remember(entry);
        if (opts.kv) await writeKvEntry(opts.kv, slot.kvKey, entry, slot.log);
        return;
    }

    const lastGood = (local?.did === did ? local : undefined) ?? (opts.kv ? await readKvEntry<T>(opts.kv, slot.kvKey, slot.log) : null);

    if (result.kind === 'disproof') {
        const is404 = result.reason === 'did-doc-http-404';
        if (is404 && lastGood && lastGood.did === did && now - lastGood.validatedAt < PIN_FRESH_MS + PIN_404_GRACE_MS) {
            logger.warn(
                {
                    ...slot.log,
                    did,
                    reason: result.reason,
                    graceRemainingMs: PIN_FRESH_MS + PIN_404_GRACE_MS - (now - lastGood.validatedAt),
                },
                '[app-did] transient 404 resolving the DID document — serving existing custody snapshot within grace period',
            );
            slot.remember({ ...lastGood, retryNotBefore: now + PIN_RETRY_BACKOFF_MS });
            return;
        }

        // The custody claim is known false. Evict everywhere — a cached "yes"
        // is now a cached wrong answer — and refuse.
        slot.forget();
        if (opts.kv) await opts.kv.delete(slot.kvKey).catch(() => undefined);
        logger.error({ ...slot.log, did, reason: result.reason }, '[app-did] custody DISPROVED — evicting and failing closed');
        throw new Error(`[app-did] pin validation failed for ${slot.subject}: ${result.reason}`);
    }

    // Unreachable. Fall back to the last known good, from either layer, even if
    // it is past `PIN_FRESH_MS` — that is the entire point of keeping it.
    if (lastGood && lastGood.did === did && now - lastGood.validatedAt < PIN_STALE_TOLERANCE_MS) {
        logger.warn(
            { ...slot.log, did, reason: result.reason, staleForMs: now - lastGood.validatedAt },
            '[app-did] DID document unreachable — serving the last proven custody snapshot',
        );
        // `validatedAt` carried over deliberately, so the staleness bound keeps
        // counting from the last real proof rather than restarting here.
        slot.remember({ ...lastGood, retryNotBefore: now + PIN_RETRY_BACKOFF_MS });
        return;
    }

    logger.error(
        { ...slot.log, did, reason: result.reason },
        '[app-did] DID document unreachable and no usable snapshot — failing closed',
    );
    throw new Error(`[app-did] cannot prove custody for ${slot.subject}: ${result.reason}`);
}

/**
 * Prove custody for ONE tenant, from cache when possible, and make the result
 * available to the synchronous `getAppDid`.
 *
 * This is the Workers replacement for the fail-closed boot gate, and it is
 * called from the auth middleware — `requireAuth` and `requireServiceToken`
 * already resolve `originAppId`, they are the tenancy boundary, and a pin is a
 * tenancy property. Putting it there rather than in a fourth middleware avoids
 * an ordering constraint between them, and means that by the time any handler
 * runs the snapshot is populated and **`getAppDid()` stays synchronous** — which
 * is what keeps `AudioPostService` and `AudioProcessingService` from having to
 * become async for no benefit.
 *
 * Three layers, cheapest first:
 *
 *   1. **Isolate-local** — the `validatedPins` map. A warm isolate pays nothing.
 *   2. **KV** — shared across isolates, so a cold isolate does not re-resolve a
 *      document another isolate proved a minute ago.
 *   3. **Resolve** — the actual DID-document fetch.
 *
 * **Blast radius is per tenant.** `validateAllPins` throws on the first
 * failure, so one bad pin fails the whole boot and takes every other tenant
 * down with it. This 503s the offending tenant and leaves the rest serving.
 *
 * Throws on failure; the caller turns that into a refusal.
 */
export async function ensureTenantPin(
    originAppId: string,
    opts: EnsurePinOptions = {},
): Promise<void> {
    // A fresh (or backing-off) snapshot is served before config is even read,
    // exactly as before this shared the state machine: the snapshot is the
    // proof, and `validateAllPins` may have built it from a pin set passed in
    // directly rather than from the environment.
    const now = opts.now?.() ?? Date.now();
    const local = validatedPins?.get(originAppId);
    if (local && now - local.validatedAt < PIN_FRESH_MS) return;
    if (local && local.retryNotBefore !== undefined && now < local.retryNotBefore) return;

    const did = parseAppDids().get(originAppId);
    if (!did) {
        // Not a cache miss — this tenant has no pin at all. Fail closed: an
        // `at://` uri cannot be well-formed without a proven DID authority.
        throw new Error(`[app-did] no app DID pinned for tenant "${originAppId}"`);
    }
    await ensureCustody<ValidatedPin>(
        {
            log: { originAppId },
            subject: `tenant "${originAppId}"`,
            kvKey: kvKey(originAppId),
            local: () => validatedPins?.get(originAppId),
            remember,
            forget: () => validatedPins?.delete(originAppId),
            entry: (proof) => ({ originAppId, ...proof }),
        },
        did,
        opts,
    );
}

/** Custody proofs for DIDs a tenant registered (`tenant_dids`), keyed by DID. */
const validatedDids = new Map<string, CustodyProofEntry>();

/**
 * Prove a REGISTERED DID still names this deployment as its space host, with
 * the same layers and rules as `ensureTenantPin`, keyed by the DID rather than
 * a tenant (specs/did-plc-and-multi-did-tenancy.md §2). Called on the write
 * path, before anything is written under the DID; reads serve the authority
 * stored on the record and need no proof.
 *
 * Unlike the app DID, an expected host is REQUIRED: without one,
 * `validateAppDid` accepts any space host, which for a tenant-supplied DID would
 * let a tenant write under anyone's. Throws on failure.
 */
export async function ensureDidCustody(did: string, opts: EnsurePinOptions = {}): Promise<void> {
    if (!opts.expectedPdsHost) {
        throw new Error(`[app-did] cannot prove custody for ${did}: no ANTIPHONY_PDS_HOST`);
    }
    await ensureCustody<CustodyProofEntry>(
        {
            log: { did },
            subject: did,
            kvKey: `did:${did}`,
            local: () => validatedDids.get(did),
            remember: (entry) => validatedDids.set(did, entry),
            forget: () => validatedDids.delete(did),
            entry: (proof) => proof,
        },
        did,
        opts,
    );
}

/** Test hook: forget every registered DID's cached proof. */
export function resetDidCustodyCache(): void {
    validatedDids.clear();
}

/** A registered DID (`tenant_dids`) that stopped proving custody. */
export interface RegisteredDidFailure {
    did: string;
    originAppId: string;
    reason: string;
    kind: AppDidFailureKind;
}

/**
 * Revalidate registered DIDs off the request path, purely to report: the
 * registry's half of the hourly drift cron (`revalidateAllPins` is the app
 * DIDs' half). Without it a registered DID whose document stopped naming this
 * deployment is only caught at its next write, which for a quiet group may be
 * never (specs/did-plc-and-multi-did-tenancy.md §2, "Cron").
 *
 * A proof refreshes the cached snapshot, so the next write under the DID is
 * served warm. A disproof evicts it everywhere, so that write fails closed
 * without re-fetching. An unreachable document is reported and left alone:
 * `ensureDidCustody`'s staleness rules decide what the next write gets.
 *
 * Requires an expected host for the reason `ensureDidCustody` does. Throws
 * without one; otherwise reports rather than throws.
 */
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
                documentHash: result.documentHash,
                validatedAt: opts.now?.() ?? Date.now(),
            };
            validatedDids.set(did, entry);
            if (opts.kv) await writeKvEntry(opts.kv, key, entry, { did });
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

/** A pin that stopped proving custody. */
export interface PinFailure {
    originAppId: string;
    did: string;
    reason: string;
    kind: AppDidFailureKind;
}

/** A pin that still proves custody, from a document nobody has acknowledged. */
export interface DocumentChange {
    originAppId: string;
    did: string;
    acknowledgement: Exclude<DocumentAcknowledgement, { status: 'acknowledged' }>;
}

/**
 * Revalidate every configured pin, off the request path, purely to report.
 *
 * This is the mechanism that actually delivers ongoing custody — the property
 * the boot gate only ever checked by accident, when a process happened to
 * restart. Driven by the Worker's hourly Cron Trigger, which also matters on a
 * low-traffic service: lazy validation alone might not re-check a quiet tenant
 * for a long time, and revocation is exactly what you want to notice quickly.
 *
 * Two different findings, kept apart because they mean different things:
 *
 *   - **`failures`** — the custody claim no longer validates. A disproved pin
 *     is evicted here and fails closed at its next request.
 *   - **`changes`** — the document still proves custody but differs from the
 *     acknowledged baseline (#117). Reported only: the pin stays served,
 *     because a legitimate key rotation looks exactly like this and must not
 *     take the tenant down. Acknowledging it is a hash update in
 *     `wrangler.jsonc`, which the deploy gate enforces.
 *
 * Reports rather than throws. Nothing is serving this call.
 */
export async function revalidateAllPins(
    opts: EnsurePinOptions = {},
): Promise<{ failures: PinFailure[]; changes: DocumentChange[] }> {
    const failures: PinFailure[] = [];
    const changes: DocumentChange[] = [];
    for (const [originAppId, did] of parseAppDids()) {
        const result = await validateAppDid(did, {
            expectedPdsHost: opts.expectedPdsHost,
            fetchImpl: opts.fetchImpl,
            plcDirectoryUrl: opts.plcDirectoryUrl,
        });
        if (result.ok) {
            const pin: ValidatedPin = {
                originAppId,
                did: result.did,
                custody: result.custody,
                document: result.document,
                documentHash: result.documentHash,
                validatedAt: opts.now?.() ?? Date.now(),
            };
            remember(pin);
            if (opts.kv) await writeKvPin(opts.kv, pin);
            const acknowledgement = documentAcknowledgement(originAppId, result.documentHash);
            if (acknowledgement.status !== 'acknowledged') {
                changes.push({ originAppId, did, acknowledgement });
            }
            continue;
        }
        failures.push({ originAppId, did, reason: result.reason, kind: result.kind });
        if (result.kind === 'disproof') {
            validatedPins?.delete(originAppId);
            if (opts.kv) await opts.kv.delete(kvKey(originAppId)).catch(() => undefined);
        }
    }
    return { failures, changes };
}

/**
 * Validate every configured pin against the four-point contract and snapshot
 * the results in memory. **Fail-closed:** a single tenant that doesn't validate
 * rejects the whole boot (throws), so the process never serves `at://` uris
 * whose authority we haven't proven points back at us.
 *
 * Call once at boot, before serving traffic. Re-running re-validates and
 * replaces the snapshot (the eventual onboarding/drift path re-enters here).
 * An empty pin set is valid (no tenants configured yet) and yields an empty
 * snapshot — `getAppDid` then throws per-tenant, not globally.
 */
export async function validateAllPins(
    opts: ValidateAppDidOptions & { raw?: string } = {},
): Promise<Map<string, ValidatedPin>> {
    const pins = parseAppDids(opts.raw);
    const snapshot = new Map<string, ValidatedPin>();
    for (const [originAppId, did] of pins) {
        const result = await validateAppDid(did, {
            expectedPdsHost: opts.expectedPdsHost,
            fetchImpl: opts.fetchImpl,
            plcDirectoryUrl: opts.plcDirectoryUrl,
        });
        if (!result.ok) {
            throw new Error(
                `[app-did] pin validation failed for tenant "${originAppId}" (${did}): ${result.reason}`,
            );
        }
        snapshot.set(originAppId, {
            originAppId,
            did: result.did,
            custody: result.custody,
            document: result.document,
            documentHash: result.documentHash,
            validatedAt: Date.now(),
        });
    }
    validatedPins = snapshot;
    logger.info(
        { tenants: Array.from(snapshot.keys()) },
        '[app-did] validated + snapshotted app-DID pins',
    );
    return snapshot;
}

/**
 * The validated app DID for a tenant, served from the boot snapshot. Throws
 * when the snapshot is missing (boot validation never ran) or the tenant is
 * absent (unpinned, or failed validation). A post `at://` uri cannot be
 * well-formed without a proven DID authority, so this is fail-closed — the sync
 * accessor every call site resolves `record.originAppId` through.
 */
export function getAppDid(originAppId: string): string {
    if (validatedPins === null) {
        throw new Error('[app-did] app-DID pins not validated; call validateAllPins() at boot');
    }
    const pin = validatedPins.get(originAppId);
    if (!pin) {
        throw new Error(`[app-did] no validated app DID for tenant "${originAppId}"`);
    }
    return pin.did;
}

/** The full validated snapshot for a tenant (document + pds endpoint), or `null`. */
export function getValidatedPin(originAppId: string): ValidatedPin | null {
    return validatedPins?.get(originAppId) ?? null;
}

/**
 * Cross-check the two per-tenant registries that must agree for a tenant to
 * work end-to-end: auth tokens (`ANTIPHONY_APP_TOKENS`: originAppId → token)
 * and app-DID pins (`ANTIPHONY_APP_DIDS`: originAppId → app DID). A tenant in
 * one but not the other is config drift:
 *  - **token, no pin** — it can authenticate, but every post write/read fails
 *    closed (`getAppDid` throws) since we can't build its `at://` authority.
 *  - **pin, no token** — the validated pin is unreachable (nothing authenticates
 *    into that tenancy).
 *
 * Logged as **warnings, not fatal**: an app may legitimately authenticate
 * without touching the posts surface, and one tenant's gap must not down the
 * whole deploy (unlike a *bad* pin, which `validateAllPins` fails closed on).
 * Takes the token app-ids as a param so this module stays decoupled from
 * `service-auth`. Call at boot after `validateAllPins()`; returns the drift for
 * diagnostics/tests.
 */
export function checkTenantRegistryDrift(tokenAppIds: Iterable<string>): {
    tokensWithoutPin: string[];
    pinsWithoutToken: string[];
} {
    const tokens = new Set(tokenAppIds);
    const pins = new Set(validatedPins?.keys() ?? []);
    const tokensWithoutPin = [...tokens].filter((id) => !pins.has(id));
    const pinsWithoutToken = [...pins].filter((id) => !tokens.has(id));
    for (const originAppId of tokensWithoutPin) {
        logger.warn(
            { originAppId },
            '[app-did] tenant has an auth token but no validated app-DID pin — it can authenticate but every post read/write fails closed; add it to ANTIPHONY_APP_DIDS',
        );
    }
    for (const originAppId of pinsWithoutToken) {
        logger.warn(
            { originAppId },
            '[app-did] tenant has an app-DID pin but no auth token — the pin is unreachable; add it to ANTIPHONY_APP_TOKENS or drop the pin',
        );
    }
    return { tokensWithoutPin, pinsWithoutToken };
}

/** Test-only: clear the in-memory snapshot so each test starts from an unvalidated state. */
export function resetValidatedPinsForTest(): void {
    validatedPins = null;
}
