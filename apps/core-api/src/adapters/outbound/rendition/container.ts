import { logger } from '../../../lib/logger.js';
import type { RenditionFetch } from './http.js';

/**
 * `apps/audio-rendition` as a Cloudflare Container, started and reached through a
 * Durable Object in this Worker.
 *
 * ## Why this exists
 *
 * The transcode service ran on Cloud Run, the last Google Cloud deployable in
 * Antiphony: its own project, service account, image registry, secret store and
 * deploy workflow, for one small ffmpeg container. Cloudflare Containers deploy
 * with this Worker (`wrangler.jsonc` § Containers), so the service now ships with
 * core-api and a self-hoster gets every enrichment stage from one
 * `wrangler deploy`. See `specs/rendition-on-containers.md`.
 *
 * ## The service did not change shape
 *
 * Same image, same three-plus-one routes, same bearer. The adapters in `http.ts`
 * and `stages.ts` still build an HTTP request; only the transport differs, which
 * is why this file hands them a `fetch` rather than a new port. The HTTP
 * transport (`ANTIPHONY_RENDITION_SERVICE_URL`) stays as the fallback for a
 * deployment without the binding, including any host that is not Cloudflare.
 *
 * ## Typed structurally
 *
 * Like `workers-ai/binding.ts` and the rate limiter, nothing here imports
 * `@cloudflare/workers-types`: the slices used are declared below, and the
 * runtime's real objects satisfy them.
 */

/** The `ctx.container` methods this file calls. */
export interface ContainerLike {
    readonly running: boolean;
    start(options?: { enableInternet?: boolean; env?: Record<string, string> }): void;
    getTcpPort(port: number): { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
    setInactivityTimeout(durationMs: number): Promise<void>;
}

export interface ContainerStateLike {
    readonly container?: ContainerLike;
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

/** The Durable Object namespace binding (`env.AUDIO_RENDITION`). */
export interface ContainerNamespaceLike {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
}

/** The port `apps/audio-rendition` listens on (`src/index.ts`). */
const CONTAINER_PORT = 8080;

/**
 * The base URL the adapters build requests against. The host is never resolved:
 * the request goes to the Durable Object, which forwards it to the container's
 * port, so this only has to be a valid URL.
 */
export const CONTAINER_ORIGIN = 'http://audio-rendition';

/**
 * Instances to spread requests across. Matches `max_instances` in
 * `wrangler.jsonc`, which is the spend cap `--max-instances 4` was on Cloud Run:
 * the bound on what a runaway dispatch loop in this Worker could spend on ffmpeg.
 * Containers have no built-in autoscaling, so a fixed pool chosen at random is
 * the documented pattern for a stateless service.
 */
export const POOL_SIZE = 4;

/**
 * How long an idle container stays up. Ten minutes: long enough that a burst of
 * replies, or a caller replaying a voicemail, finds it warm; short enough that a
 * quiet service costs nothing. Cloud Run scaled to zero on a similar clock.
 */
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

/** Readiness: poll `/health` this often, this many times (~20 s, past a cold start). */
const READY_POLL_MS = 200;
const READY_ATTEMPTS = 100;

/**
 * The Worker vars and secrets the container needs, copied into its environment
 * at start. A container sees none of the Worker's env on its own.
 *
 * The R2 keys are here because `/render` writes renditions through R2's S3 API
 * (`apps/audio-rendition/src/lib/blob-store.ts`). Replacing that with this
 * Worker's own R2 binding, so no R2 key exists at all, is the follow-up named in
 * `specs/rendition-on-containers.md` § 4.
 */
const CONTAINER_ENV_KEYS = [
    'SYSTEM_AUTH_TOKEN',
    'RENDITION_SERVICE_TOKEN',
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'ANTIPHONY_R2_BUCKET',
    'ANTIPHONY_RNNOISE_MODEL',
    'COMMIT_SHA',
    'BUILD_TIME',
    'LOG_LEVEL',
    'NODE_ENV',
] as const;

export function containerEnv(env: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of CONTAINER_ENV_KEYS) {
        const value = env[key];
        if (typeof value === 'string' && value.trim() !== '') out[key] = value;
    }
    return out;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The Durable Object that owns one container instance.
 *
 * One object per pool slot (`instance-0` … `instance-3`). It starts its
 * container on the first request, waits for `/health`, and forwards. Concurrent
 * requests share one startup, and a failed startup is retried by the next
 * request rather than cached.
 *
 * It keeps no state: renditions live in R2 and the ingest stages are bytes in,
 * bytes out, so any instance can serve any request.
 */
export class AudioRenditionContainer {
    private starting: Promise<void> | undefined;

    constructor(
        private readonly ctx: ContainerStateLike,
        private readonly env: Record<string, unknown>,
    ) {
        // A Durable Object that restarts (after a deploy, say) while its
        // container runs comes back without the timeout, and the container would
        // stop shortly after. Set it again.
        const container = ctx.container;
        if (container?.running) {
            void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
        }
    }

    async fetch(request: Request): Promise<Response> {
        const container = this.ctx.container;
        if (!container) {
            // The class is bound but `wrangler.jsonc` attaches no container to it.
            return Response.json({ error: 'No container is configured for AudioRenditionContainer' }, { status: 503 });
        }

        try {
            this.starting ??= this.startAndWaitForPort(container).finally(() => {
                this.starting = undefined;
            });
            await this.starting;
        } catch (err) {
            logger.error({ err }, '[rendition] container did not become ready');
            return Response.json({ error: 'Transcode backend not ready' }, { status: 503 });
        }

        const url = new URL(request.url);
        const forwarded = new Request(`http://container${url.pathname}${url.search}`, request);
        forwarded.headers.delete('host');
        return container.getTcpPort(CONTAINER_PORT).fetch(forwarded);
    }

    private async startAndWaitForPort(container: ContainerLike): Promise<void> {
        if (!container.running) {
            container.start({
                // Needed for R2's S3 endpoint, which `/render` writes through.
                // Goes away with the R2 key in the § 4 follow-up.
                enableInternet: true,
                env: containerEnv(this.env),
            });
        }
        await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

        // `start()` returns before the server listens. Poll the unauthenticated
        // health route, as the platform's own examples do.
        const port = container.getTcpPort(CONTAINER_PORT);
        let lastError: unknown;
        for (let attempt = 0; attempt < READY_ATTEMPTS; attempt++) {
            try {
                const res = await port.fetch('http://container/health', { signal: AbortSignal.timeout(1000) });
                await res.body?.cancel();
                if (res.ok) return;
                lastError = new Error(`health returned ${res.status}`);
            } catch (err) {
                lastError = err;
            }
            await wait(READY_POLL_MS);
        }
        throw new Error('audio-rendition container did not answer /health', { cause: lastError });
    }
}

// ─── The binding, made reachable from the adapters ────────────────────────────
//
// Same arrangement as `workers-ai/binding.ts`: a binding only ever arrives as a
// handler's `env`, and provider availability is answered with no arguments, so
// `worker.ts` hands it over at the top of every handler.

let namespace: ContainerNamespaceLike | undefined;

/** Called by `worker.ts` with each handler's `env`. Idempotent. */
export function bindRenditionContainer(env: unknown): void {
    const candidate =
        typeof env === 'object' && env !== null && 'AUDIO_RENDITION' in env ? env.AUDIO_RENDITION : undefined;
    if (isNamespace(candidate)) namespace = candidate;
}

function isNamespace(x: unknown): x is ContainerNamespaceLike {
    return (
        typeof x === 'object' &&
        x !== null &&
        'idFromName' in x &&
        typeof x.idFromName === 'function' &&
        'get' in x &&
        typeof x.get === 'function'
    );
}

export function renditionContainer(): ContainerNamespaceLike | undefined {
    return namespace;
}

/** Test seam: install a fake namespace, or clear it with `undefined`. */
export function setRenditionContainerForTest(ns: ContainerNamespaceLike | undefined): void {
    namespace = ns;
}

/**
 * A `fetch` that goes to a random pool instance instead of the network.
 *
 * The adapters pass an `AbortSignal.timeout` for their budgets (8 s for a live
 * `<Play>`, 120 s for an ingest stage). A Durable Object stub's `fetch` is not
 * guaranteed to honour a request signal, so the budget is enforced here by
 * racing it: the caller gets its prompt failure either way, which is the whole
 * point of the 8 s budget.
 */
export function containerFetch(ns: ContainerNamespaceLike, random: () => number = Math.random): RenditionFetch {
    return async (input, init) => {
        const name = `instance-${Math.floor(random() * POOL_SIZE)}`;
        const stub = ns.get(ns.idFromName(name));
        const request = new Request(input, init);
        const signal = init?.signal;
        if (!signal) return stub.fetch(request);
        if (signal.aborted) throw signal.reason;
        return Promise.race([
            stub.fetch(request),
            new Promise<never>((_, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
        ]);
    };
}
