import type { ServiceAuthSigner } from './service-auth';

/**
 * Shared HTTP/XRPC transport helpers for `@phonicfactory/antiphony-client`.
 * Kept internal so `./audio` and `./client` share request logic without
 * introducing any circular import.
 */

export class AntiphonyClientError extends Error {
    readonly status: number;
    readonly code: string;
    readonly requestId: string | null;

    constructor(status: number, code: string, message: string, requestId: string | null = null) {
        super(message);
        this.name = 'AntiphonyClientError';
        this.status = status;
        this.code = code;
        this.requestId = requestId;
    }
}

export interface AntiphonyClientConfig {
    /** Base URL of the Antiphony API (e.g. `https://api.antiphony.dev`). */
    baseUrl: string;
    /** Default acting actor id (`X-Antiphony-Acting-Actor`). */
    defaultActor?: string;
    /** Default acting actor DID (`X-Antiphony-Acting-Actor-Did`). */
    defaultActorDid?: string;
    /** ES256 signer for `Authorization: Bearer <jwt>` (`createServiceAuthSigner`). Omit for public-only reads. */
    signServiceAuth?: ServiceAuthSigner;
    /** Custom `fetch` implementation (defaults to global `fetch`). */
    fetch?: typeof fetch;
}

export interface CallOptions {
    /** Acting actor id for this call (overrides `defaultActor`). */
    actor?: string;
    /** Acting actor DID for this call (overrides `defaultActorDid`). */
    actorDid?: string;
    /** `Idempotency-Key` header (`createPost`, `uploadAudio`). */
    idempotencyKey?: string;
    /** Optional `X-Request-ID` for cross-service log correlation. */
    requestId?: string;
    /** AbortSignal forwarded to `fetch`. */
    signal?: AbortSignal;
}

export function buildUrl(
    baseUrl: string,
    nsid: string,
    params?: Record<string, string | number | string[] | undefined>,
): string {
    let end = baseUrl.length;
    while (end > 0 && baseUrl.charCodeAt(end - 1) === 47 /* '/' */) end--;
    const root = baseUrl.slice(0, end);
    const url = new URL(`${root}/xrpc/${nsid}`);
    if (params) {
        for (const [key, value] of Object.entries(params)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
                for (const item of value) url.searchParams.append(key, item);
            } else {
                url.searchParams.set(key, String(value));
            }
        }
    }
    return url.toString();
}

export interface XrpcTransport {
    fetchImpl: typeof fetch;
    headersFor(
        nsid: string,
        opts?: CallOptions,
        extra?: Record<string, string>,
    ): Promise<Record<string, string>>;
    parseResponse<T>(res: Response): Promise<T>;
    query<T>(
        nsid: string,
        params?: Record<string, string | number | string[] | undefined>,
        opts?: CallOptions,
    ): Promise<T>;
    procedure<T>(nsid: string, body: unknown, opts?: CallOptions): Promise<T>;
}

export function createTransport(config: AntiphonyClientConfig): XrpcTransport {
    const fetchImpl = config.fetch ?? fetch;

    async function headersFor(
        nsid: string,
        opts?: CallOptions,
        extra?: Record<string, string>,
    ): Promise<Record<string, string>> {
        const headers: Record<string, string> = { ...extra };
        if (config.signServiceAuth) {
            const jwt = await config.signServiceAuth({ kind: 'xrpc', lxm: nsid });
            headers['authorization'] = `Bearer ${jwt}`;
        }
        const actor = opts?.actor ?? config.defaultActor;
        const actorDid = opts?.actorDid ?? config.defaultActorDid;
        if (actor) {
            headers['x-antiphony-acting-actor'] = actor;
            if (actorDid) headers['x-antiphony-acting-actor-did'] = actorDid;
        }
        if (opts?.idempotencyKey) {
            headers['idempotency-key'] = opts.idempotencyKey;
        }
        if (opts?.requestId) {
            headers['x-request-id'] = opts.requestId;
        }
        return headers;
    }

    async function parseResponse<T>(res: Response): Promise<T> {
        const requestId = res.headers.get('x-request-id');
        if (res.ok) {
            return (await res.json()) as T;
        }
        let code = 'UnknownError';
        let message = `HTTP ${res.status}`;
        try {
            const body = (await res.json()) as { error?: unknown; message?: unknown };
            if (typeof body.error === 'string') code = body.error;
            if (typeof body.message === 'string') message = body.message;
        } catch {
            // Non-JSON error body; keep status fallback.
        }
        throw new AntiphonyClientError(res.status, code, message, requestId);
    }

    async function query<T>(
        nsid: string,
        params?: Record<string, string | number | string[] | undefined>,
        opts?: CallOptions,
    ): Promise<T> {
        const res = await fetchImpl(buildUrl(config.baseUrl, nsid, params), {
            method: 'GET',
            headers: await headersFor(nsid, opts),
            signal: opts?.signal,
        });
        return parseResponse<T>(res);
    }

    async function procedure<T>(nsid: string, body: unknown, opts?: CallOptions): Promise<T> {
        const res = await fetchImpl(buildUrl(config.baseUrl, nsid), {
            method: 'POST',
            headers: await headersFor(nsid, opts, { 'content-type': 'application/json' }),
            body: JSON.stringify(body),
            signal: opts?.signal,
        });
        return parseResponse<T>(res);
    }

    return { fetchImpl, headersFor, parseResponse, query, procedure };
}
