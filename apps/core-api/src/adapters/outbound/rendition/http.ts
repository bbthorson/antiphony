import type { Logger } from '@antiphony/core/ports/logger';
import type {
    RenditionRequest,
    RenditionServicePort,
} from '../../../ports/rendition-service.js';
import { CONTAINER_ORIGIN, containerFetch, renditionContainer } from './container.js';

/**
 * HTTP binding for `RenditionServicePort` — one authenticated POST at
 * `apps/audio-rendition`.
 *
 * Portable by construction: a `fetch` with a JSON body and a bearer, which is
 * the same reason the Cloud Tasks adapter was written against the REST surface
 * rather than the gRPC client. Nothing here is Workers-specific.
 *
 * ## The budget is the load-bearing part
 *
 * The consumer this exists for is a Twilio `<Play>` fetch on a live call. A
 * caller waiting on a cold transcode is hearing silence, and
 * `specs/mp3-rendition-stage.md` is emphatic that deleting that failure is the
 * whole point of the work — so an unbounded wait here would reintroduce it
 * while looking like a feature.
 *
 * So: wait briefly, and on expiry give up on THIS request. The transcode is not
 * cancelled by us giving up — the service is already running ffmpeg and will
 * write the rendition when it finishes — so the next request for the same
 * `(cid, format)` is a cache hit. That is the "degrade once, warm the cache"
 * shape Vox Pop's IVR already uses for the same reason, and it is why the caller
 * treats `false` as "not available yet" rather than "never".
 */

/**
 * How long to wait for a transcode before answering without one.
 *
 * Chosen against the consumer, not the work: a voicemail-length clip transcodes
 * in about a second, so anything that has not finished in eight is either a cold
 * container start or something wrong — and in both cases the caller is better
 * served by a prompt "no" it can degrade from than by a connection held open.
 */
const RENDER_TIMEOUT_MS = 8_000;

/** How a request reaches the service: the network, or the container binding. */
export type RenditionFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface RenditionServiceConfig {
    /** Base URL of the deployed service, no trailing slash. */
    baseUrl: string;
    /** The shared secret its `/render` route authenticates with. */
    systemAuthToken: string;
    /**
     * The transport. Absent means the global `fetch` over the network
     * (`ANTIPHONY_RENDITION_SERVICE_URL`); the container binding supplies one
     * that goes to a Durable Object instead (`container.ts`).
     */
    fetch?: RenditionFetch;
    /** Which backend this is, for logs and `/health`. Absent means `url`. */
    backend?: 'container' | 'url';
}

/**
 * What the container backend needs before it is used, beyond the binding: the
 * bearer, and R2 keys for `/render`'s writes (see `container.ts`
 * § CONTAINER_ENV_KEYS).
 *
 * Requiring the R2 keys is what makes the cutover safe. Deploying the binding
 * changes nothing until these are set as Worker secrets; until then the URL
 * backend keeps serving, rather than every mp3 miss going to a container that
 * cannot write its result.
 */
const CONTAINER_REQUIRED_ENV = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'] as const;

/** The container backend's missing settings, or `[]` when it is ready. Ignores the binding. */
export function containerBackendMissing(): string[] {
    const missing: string[] = CONTAINER_REQUIRED_ENV.filter((key) => !process.env[key]?.trim());
    if (!systemAuthTokenValue()) missing.push('SYSTEM_AUTH_TOKEN');
    return missing;
}

function systemAuthTokenValue(): string | undefined {
    return process.env.RENDITION_SERVICE_TOKEN?.trim() || process.env.SYSTEM_AUTH_TOKEN?.trim() || undefined;
}

/**
 * Read config from env, or report what is missing.
 *
 * Both values or neither. A URL with no token would produce a service call that
 * 401s on every miss — a rendition path that looks configured and never
 * succeeds, which is worse than one that is plainly off.
 */
export function renditionServiceConfig():
    | { config: RenditionServiceConfig; missing?: undefined }
    | { config?: undefined; missing: string[] } {
    // The container binding wins when it is bound AND ready. A bound but
    // unready one falls through to the URL, so a deploy that adds the binding
    // before its secrets exist keeps the old backend serving.
    const ns = renditionContainer();
    if (ns && containerBackendMissing().length === 0) {
        return {
            config: {
                baseUrl: CONTAINER_ORIGIN,
                systemAuthToken: systemAuthTokenValue()!,
                fetch: containerFetch(ns),
                backend: 'container',
            },
        };
    }

    const baseUrl = process.env.ANTIPHONY_RENDITION_SERVICE_URL?.trim().replace(/\/+$/, '');
    const systemAuthToken = systemAuthTokenValue();

    const missing: string[] = [];
    if (!baseUrl) missing.push('ANTIPHONY_RENDITION_SERVICE_URL');
    if (!systemAuthToken) missing.push('SYSTEM_AUTH_TOKEN');

    if (missing.length > 0) return { missing };
    return { config: { baseUrl: baseUrl!, systemAuthToken: systemAuthToken!, backend: 'url' } };
}

export function httpRenditionService(
    config: RenditionServiceConfig,
    logger: Logger,
    // Injected so the adapter's tests can assert the request it builds without
    // standing up the service. Production passes nothing.
    fetchImpl: RenditionFetch = config.fetch ?? ((input, init) => fetch(input, init)),
): RenditionServicePort {
    return {
        async ensure(request: RenditionRequest): Promise<boolean> {
            try {
                const res = await fetchImpl(`${config.baseUrl}/render`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        authorization: `Bearer ${config.systemAuthToken}`,
                    },
                    body: JSON.stringify(request),
                    signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
                });

                if (res.ok) return true;

                // 404 means the SOURCE does not exist — the caller asked for a
                // rendition of audio that is not there. Logged at `warn`
                // because it is a normal consequence of a bad request rather
                // than a fault, and separated from the rest because the two
                // send someone to different places.
                if (res.status === 404) {
                    logger.warn({ ...request }, '[rendition] no source blob to derive from');
                    return false;
                }

                logger.error(
                    { ...request, status: res.status },
                    '[rendition] service refused the render',
                );
                return false;
            } catch (err) {
                // A timeout lands here, and it is the expected case rather than
                // an exceptional one: the transcode is still running and will
                // land, so the NEXT request for this pair is a cache hit. Kept
                // at `warn` for that reason — paging on it would page on cold
                // starts.
                const timedOut = err instanceof Error && err.name === 'TimeoutError';
                if (timedOut) {
                    logger.warn(
                        { ...request, budgetMs: RENDER_TIMEOUT_MS },
                        '[rendition] render exceeded this request budget; it should land for the next one',
                    );
                } else {
                    logger.error({ ...request, err }, '[rendition] service unreachable');
                }
                return false;
            }
        },
    };
}

/**
 * The transcode backend in use, for `/health`: `container`, `url`, or `none`.
 *
 * When the container binding is bound but not used yet, `containerMissing` names
 * the settings it is waiting for (names only, never values). That is the line
 * that says whether the cutover in `specs/rendition-on-containers.md` § 3 has
 * happened, without reading logs.
 */
export function renditionHealth(): { backend: 'container' | 'url' | 'none'; containerMissing?: string[] } {
    const resolved = renditionServiceConfig();
    const backend = resolved.config?.backend ?? 'none';
    if (renditionContainer() && backend !== 'container') {
        return { backend, containerMissing: containerBackendMissing() };
    }
    return { backend };
}
