import {
    WEBHOOK_EVENT_TYPES,
    WEBHOOK_SIGNATURE_HEADER,
    WebhookEventSchema,
    type WebhookEvent,
} from '../types/webhooks';
import { extractAtprotoMultikey, verifyWebhookSignature } from './webhook-signature';

/**
 * Everything a receiver must check before acting on an Antiphony webhook
 * (`specs/enrichment-webhooks.md`), in one call: the signature, that the event
 * is for this app, its age, and its shape. What to DO with an event stays with
 * the app.
 */

/** Request headers: a `Headers` object, or Node's plain record. */
export type WebhookHeaders =
    | { get(name: string): string | null | undefined }
    | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface ReceiveWebhookInput {
    /** The body EXACTLY as received. Read it once, before any JSON parsing. */
    rawBody: string | Uint8Array | ArrayBuffer;
    headers: WebhookHeaders;
    /** This app's own DID: the `originAppId` an event must carry. */
    appDid: string;
    /** The Antiphony this app trusts, e.g. `did:web:api.antiphony.dev`. Its key is fetched and cached. */
    antiphonyDid: string;
    /** Refuse events whose signed `occurredAt` is further than this from now. Default 30 minutes. */
    maxAgeMs?: number;
    /** Override the global `fetch` used to read Antiphony's DID document. */
    fetch?: typeof fetch;
    /** Override the clock, for tests. */
    now?: () => number;
}

export type WebhookRejection =
    /** Missing, malformed or wrong signature. */
    | 'bad-signature'
    /** Antiphony's key could not be read. The only rejection worth a retry, hence its 503. */
    | 'key-unavailable'
    /** Signed by Antiphony, but for another app. */
    | 'wrong-app'
    /** `occurredAt` is outside `maxAgeMs`. */
    | 'stale'
    /** Not JSON, or a known event type with an unexpected shape. */
    | 'malformed';

/**
 * `status` is the HTTP status to answer with. Antiphony retries a 5xx and gives
 * up on a 4xx. Answer an `event` with it once the work is stored or queued.
 */
export type ReceivedWebhook =
    | { kind: 'event'; status: 204; event: WebhookEvent }
    /** A type newer than this release. Acknowledge it and move on. */
    | { kind: 'ignored'; status: 202; type: string }
    | { kind: 'rejected'; status: 400 | 401 | 403 | 503; reason: WebhookRejection };

/**
 * Half an hour, not minutes: the remote-post sweep stamps every event of a run
 * with the run's start, and a run may last 15 minutes.
 */
const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
/** Re-read the DID document this often, so a withdrawn key stops being trusted. */
const KEY_MAX_AGE_MS = 60 * 60 * 1000;
/**
 * With a key in hand, at most one re-read a minute, so forged requests cannot
 * make this app hammer Antiphony. Without one there is no wait: Antiphony makes
 * its three attempts 200 ms apart, and the next should get a fresh try.
 */
const KEY_RETRY_MS = 60 * 1000;
/** Antiphony waits 3 seconds for an answer. */
const KEY_FETCH_TIMEOUT_MS = 2000;

interface CachedKey {
    /** Absent until a read succeeds. */
    multikey?: string;
    readAt: number;
    triedAt: number;
}

/**
 * Per Antiphony DID. Holds results, never a pending promise: a Worker may not
 * await one request's I/O from another.
 */
const keys = new Map<string, CachedKey>();

/**
 * Check one delivery. Never throws for anything a sender controls; throws a
 * `TypeError` only when `antiphonyDid` is not a `did:web`, which is this app's
 * own configuration.
 */
export async function receiveWebhook(input: ReceiveWebhookInput): Promise<ReceivedWebhook> {
    const now = (input.now ?? Date.now)();
    const documentUrl = didWebDocumentUrl(input.antiphonyDid);
    const signatureHeader = headerOf(input.headers, WEBHOOK_SIGNATURE_HEADER);
    // Before any key is fetched: an unsigned request costs nothing.
    if (!signatureHeader) return rejected(401, 'bad-signature');

    const signed = async (publicKey: string): Promise<boolean> =>
        verifyWebhookSignature({ publicKey, rawBody: input.rawBody, signatureHeader });
    const refresh = (): Promise<string | undefined> =>
        readKey(input.antiphonyDid, documentUrl, input.fetch ?? globalThis.fetch, now);

    const cached = keys.get(input.antiphonyDid);
    let key = cached?.multikey;
    if (!key || now - (cached?.readAt ?? 0) >= KEY_MAX_AGE_MS) key = (await refresh()) ?? key;
    if (!key) return rejected(503, 'key-unavailable');
    if (!(await signed(key))) {
        // Antiphony may have changed its key since the last read.
        const fresh = await refresh();
        if (!fresh || fresh === key || !(await signed(fresh))) return rejected(401, 'bad-signature');
    }

    let body: unknown;
    try {
        body = JSON.parse(textOf(input.rawBody));
    } catch {
        return rejected(400, 'malformed');
    }
    if (typeof body !== 'object' || body === null) return rejected(400, 'malformed');
    const { type, originAppId, occurredAt } = body as Record<string, unknown>;
    if (typeof type !== 'string' || typeof occurredAt !== 'string') return rejected(400, 'malformed');
    if (originAppId !== input.appDid) return rejected(403, 'wrong-app');

    const age = Math.abs(now - Date.parse(occurredAt));
    if (Number.isNaN(age)) return rejected(400, 'malformed');
    if (age > (input.maxAgeMs ?? DEFAULT_MAX_AGE_MS)) return rejected(400, 'stale');

    if (!(WEBHOOK_EVENT_TYPES as readonly string[]).includes(type)) return { kind: 'ignored', status: 202, type };
    const parsed = WebhookEventSchema.safeParse(body);
    return parsed.success ? { kind: 'event', status: 204, event: parsed.data } : rejected(400, 'malformed');
}

function rejected(status: 400 | 401 | 403 | 503, reason: WebhookRejection): ReceivedWebhook {
    return { kind: 'rejected', status, reason };
}

/** Read the key from the DID document, or `undefined` if that failed or was tried too recently. */
async function readKey(did: string, url: string, doFetch: typeof fetch, now: number): Promise<string | undefined> {
    const cached = keys.get(did);
    if (cached?.multikey && now - cached.triedAt < KEY_RETRY_MS) return undefined;
    const entry: CachedKey = { ...cached, readAt: cached?.readAt ?? 0, triedAt: now };
    keys.set(did, entry);
    try {
        const res = await doFetch(url, { redirect: 'manual', signal: AbortSignal.timeout(KEY_FETCH_TIMEOUT_MS) });
        if (!res.ok) return undefined;
        const document = (await res.json()) as { id?: unknown } | null;
        if (document?.id !== did) return undefined;
        const multikey = extractAtprotoMultikey(document);
        if (!multikey) return undefined;
        entry.multikey = multikey;
        entry.readAt = now;
        return multikey;
    } catch {
        return undefined;
    }
}

/** `did:web:host` → `https://host/.well-known/did.json`, with http for loopback development. */
function didWebDocumentUrl(did: string): string {
    const match = /^did:web:([A-Za-z0-9.-]+)(?:%3A(\d{1,5}))?$/i.exec(did);
    if (!match) throw new TypeError(`antiphonyDid must be a did:web of a host, such as did:web:api.antiphony.dev; got "${did}"`);
    const [, host, port] = match;
    const scheme = host === 'localhost' || host === '127.0.0.1' ? 'http' : 'https';
    return `${scheme}://${host}${port ? `:${port}` : ''}/.well-known/did.json`;
}

function headerOf(headers: WebhookHeaders, name: string): string | undefined {
    if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
    for (const [key, value] of Object.entries(headers)) {
        // Node joins or arrays repeated headers; a repeated signature is not one we sent.
        if (key.toLowerCase() === name.toLowerCase()) return typeof value === 'string' ? value : undefined;
    }
    return undefined;
}

function textOf(body: string | Uint8Array | ArrayBuffer): string {
    return typeof body === 'string' ? body : new TextDecoder().decode(body);
}
