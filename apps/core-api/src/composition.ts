import { RemotePostService } from '@antiphony/core/services/remote-posts';
import { ProcessingHealthService } from '@antiphony/core/services/processing-health';
import { TenantService } from '@antiphony/core/services/tenants';
import { makeStorageService, type StorageService } from '@antiphony/core/services/storage';
import type { AudioProcessingDependencies } from '@antiphony/core/ports/audio-processing-dependencies';
import type { BlobStore } from '@antiphony/core/ports/storage-dependencies';

import { r2BlobStore } from './adapters/outbound/r2/blob-store.js';
import type { R2BucketLike } from './adapters/outbound/r2/bucket.js';
import {
    durableObjectRateLimitStore,
    type DurableObjectNamespaceLike,
} from './adapters/outbound/durable-objects/rate-limiter.js';
import {
    containerBackendMissing,
    httpRenditionService,
    renditionServiceConfig,
} from './adapters/outbound/rendition/http.js';
import { renditionContainer } from './adapters/outbound/rendition/container.js';
import type { RenditionServicePort } from './ports/rendition-service.js';
import { logger } from './lib/logger.js';
import { neonSqlClient } from './adapters/outbound/postgres/client.js';
import { webhookNotifier } from './adapters/outbound/webhook/notifier.js';
import { postgresRemotePostDependencies } from './adapters/outbound/postgres/remote-posts-dependencies.js';
import { postgresProcessingHealthDependencies } from './adapters/outbound/postgres/processing-health-dependencies.js';
import { postgresTenantDependencies } from './adapters/outbound/postgres/tenant-dependencies.js';
import { postgresRemoteProcessingDependencies } from './adapters/outbound/postgres/remote-processing-dependencies.js';
import { publicRepo } from './adapters/outbound/atproto/public-repo.js';
import { spaceRepo } from './adapters/outbound/atproto/space-repo.js';
import { postgresRateLimitStore } from './adapters/outbound/postgres/rate-limit-store.js';
import { postgresIdempotencyStore } from './adapters/outbound/postgres/idempotency-store.js';

import type { RateLimitStore } from './ports/rate-limit-store.js';
import type { IdempotencyStore } from './ports/idempotency-store.js';
import type { SqlClient } from './ports/sql-client.js';
import { createPostgresReplayGuard, type ReplayGuard } from './lib/atproto-service-auth.js';
import { R2_BUCKET_NAME } from './lib/app-config.js';
import { createAppViewServices, type AppViewServices } from './appview/composition.js';

/**
 * The composition root — the one place that decides which bindings back the
 * ports, and the only module that knows both halves exist.
 *
 * Internally composes two layers:
 *   - Layer 1 (`CoreServices`): flat audio processing, remote post registration,
 *     blob storage, webhooks, processing health, and tenant registration.
 *   - Layer 2 (`AppViewServices`, `./appview/composition.ts`): optional
 *     call-and-response AppView, hosted posts, hosted Spaces, custodial DIDs,
 *     and tenant stats.
 */

export interface CoreServices {
    /** Audio whose record lives in another repo (specs/audio-service-mode.md). */
    remotePostService: RemotePostService;
    /** The operator's view of the tenant's audio processing (specs/processing-health.md). */
    processingHealthService: ProcessingHealthService;
    /** ATProto-native tenant registrations (dev.antiphony.tenant.register). */
    tenantService: TenantService;
    /** Outbound DID-signed webhook notifier. */
    notifier: ReturnType<typeof webhookNotifier>;
    storage: StorageService;
    /** The processing binding for remote posts, keyed by URI (specs/audio-service-mode.md §6). */
    remoteProcessingDeps: AudioProcessingDependencies;
    rateLimitStore: RateLimitStore;
    idempotencyStore: IdempotencyStore;
    /**
     * Atomic `jti` replay guard backed by `seen_tokens`
     * (`migrations/0016_seen_tokens.sql`). Optional so unit-test stubs that omit
     * it still compile and verify tokens without replay persistence.
     */
    replayGuard?: ReplayGuard;
    /**
     * The raw SQL handle. Present for maintenance work that is not a domain
     * operation and so has no port to reach through — today only the TTL sweep
     * the Worker's cron drives. (The cron's blob drain goes through
     * `postDeletionService`, which has one.)
     */
    sql: SqlClient;
    /**
     * The transcode backend, when this deployment has one configured.
     */
    renditionService?: RenditionServicePort;
    /**
     * Which backend got wired — for `/health` and for log context.
     */
    backend: 'postgres';
}

export interface Services extends CoreServices, AppViewServices {}

/**
 * Everything the composition root reads, gathered so the two runtimes differ in
 * ONE function rather than at every lookup.
 *
 * `R2Bucket` and `Hyperdrive` arrive as live binding objects in a Worker and are
 * simply absent under Node — which is also the selection signal, so there is no
 * separate `ANTIPHONY_BACKEND=postgres` flag to keep in sync with the bindings
 * that would have to be present for it to mean anything. A deployment cannot
 * ask for Postgres and forget to attach the database.
 */
export interface RuntimeEnv {
    /** Postgres connection string. From Hyperdrive in a Worker, `DATABASE_URL` under Node. */
    databaseUrl?: string;
    /** R2 binding. Worker only. */
    r2Bucket?: R2BucketLike;
    r2BucketName?: string;
    /** Durable Object namespace backing rate-limit buckets. Worker only. */
    rateLimiter?: DurableObjectNamespaceLike;
}

/**
 * Read a `RuntimeEnv` out of whatever the runtime handed us.
 *
 * A Worker's `env` carries binding OBJECTS (`env.BLOBS` is an R2Bucket,
 * `env.HYPERDRIVE` exposes `.connectionString`); Node has strings on
 * `process.env`. Both shapes are normalised here so nothing downstream branches
 * on runtime.
 */
export function readRuntimeEnv(env?: Record<string, unknown>): RuntimeEnv {
    const bindings = env ?? {};

    // Hyperdrive hands back a LOCAL pooled connection string — not the Neon
    // credential — and is preferred here for that reason. Nothing binds it
    // today: an HTTPS-derived-from-hostname driver cannot talk to a string that
    // points into Cloudflare's network, so the deployed Worker takes
    // `DATABASE_URL` as a secret instead. See specs/archive/cloudflare-migration.md
    // § Verified deploy blockers. This preference stays because it is the
    // correct order the moment the driver can use it (option B), and because
    // inverting it would make a future Hyperdrive binding silently dead config.
    const hyperdrive = bindings.HYPERDRIVE as { connectionString?: string } | undefined;
    const databaseUrl =
        hyperdrive?.connectionString ??
        (typeof bindings.DATABASE_URL === 'string' ? bindings.DATABASE_URL : undefined) ??
        (typeof process !== 'undefined' ? process.env.DATABASE_URL?.trim() : undefined) ??
        undefined;

    const r2Bucket = bindings.BLOBS as R2BucketLike | undefined;
    const rateLimiter = bindings.RATE_LIMITER as DurableObjectNamespaceLike | undefined;

    return {
        databaseUrl: databaseUrl || undefined,
        r2Bucket: r2Bucket && typeof r2Bucket.get === 'function' ? r2Bucket : undefined,
        r2BucketName:
            (typeof bindings.ANTIPHONY_R2_BUCKET === 'string'
                ? bindings.ANTIPHONY_R2_BUCKET
                : undefined) ?? R2_BUCKET_NAME,
        // Probed the same way as the R2 binding: a value in the slot that is
        // not the binding shape means someone set a var where a binding
        // belongs, and building the store around it would fail later, inside a
        // request, on the read path.
        rateLimiter:
            rateLimiter && typeof rateLimiter.idFromName === 'function' ? rateLimiter : undefined,
    };
}

/** What a deployment is missing when it has not bound a required resource. */
function missingBinding(what: string, binding: string): Error {
    return new Error(
        `[composition] no ${what} available: bind ${binding}. See specs/archive/cloudflare-migration.md § Secrets.`,
    );
}

/**
 * Build the service graph for one environment.
 *
 * Storage and the database are still read independently — they are separate
 * bindings and a deployment can get one wrong without the other — but both are
 * now required. The migration-era state where blobs were still on GCS while
 * records had moved is over, so there is nothing to fall back to and a missing
 * binding is an error.
 */
function createCoreServices(env: RuntimeEnv): CoreServices {
    const blob: BlobStore =
        env.r2Bucket && env.r2BucketName
            ? r2BlobStore({ bucket: env.r2Bucket, bucketName: env.r2BucketName })
            : raise(missingBinding('blob store', 'BLOBS'));

    const storage = makeStorageService(blob);

    const sql: SqlClient = env.databaseUrl
        ? neonSqlClient(env.databaseUrl)
        : raise(missingBinding('database', 'DATABASE_URL (or HYPERDRIVE)'));

    const rateLimitStore = env.rateLimiter
        ? durableObjectRateLimitStore(env.rateLimiter)
        : postgresRateLimitStore(sql);

    const rendition = renditionServiceConfig();
    if (renditionContainer() && rendition.config?.backend !== 'container') {
        logger.warn(
            { missing: containerBackendMissing(), using: rendition.config?.backend ?? 'none' },
            '[rendition] container binding present but not ready — still on the previous backend',
        );
    }
    if (!rendition.config && rendition.missing.length === 1) {
        logger.error(
            { missing: rendition.missing },
            '[rendition] partially configured — on-demand renditions are OFF; pre-warmed ones still serve',
        );
    }

    const remoteProcessingDeps = postgresRemoteProcessingDependencies(sql, storage);
    const tenantDeps = postgresTenantDependencies(sql);
    const notifier = webhookNotifier(logger, tenantDeps);

    return {
        remotePostService: new RemotePostService(
            postgresRemotePostDependencies(sql, storage),
            publicRepo(),
            notifier,
            logger,
            spaceRepo(),
        ),
        processingHealthService: new ProcessingHealthService(
            postgresProcessingHealthDependencies(sql, remoteProcessingDeps),
        ),
        tenantService: new TenantService(tenantDeps),
        notifier,
        storage,
        remoteProcessingDeps,
        idempotencyStore: postgresIdempotencyStore(sql),
        replayGuard: createPostgresReplayGuard(sql),
        sql,
        backend: 'postgres',
        rateLimitStore,
        renditionService: rendition.config
            ? httpRenditionService(rendition.config, logger)
            : undefined,
    };
}

export function createServices(env: RuntimeEnv): Services {
    const core = createCoreServices(env);
    const remoteDeps = postgresRemotePostDependencies(core.sql, core.storage);
    const appView = createAppViewServices({
        sql: core.sql,
        storage: core.storage,
        notifier: core.notifier,
        getRemotePost: remoteDeps.getRemotePost,
    });
    return {
        ...core,
        ...appView,
        // Keep processing health covering both hosted posts (Layer 2) and remote
        // posts (Layer 1) for full backward compatibility with Vox Pop & Bardcast.
        processingHealthService: new ProcessingHealthService(
            postgresProcessingHealthDependencies(core.sql, appView.audioProcessingDeps),
        ),
    };
}

/** Throw from an expression position, so the selections above stay expressions. */
function raise(err: Error): never {
    throw err;
}

const cache = new WeakMap<object, Services>();
/** Slot for Node, where there is no env object to key the WeakMap on. */
let nodeServices: Services | undefined;

/**
 * The service graph for this environment, built once and reused.
 *
 * Call this from a handler rather than importing services directly — an import
 * binds at module load, which is exactly what a Worker cannot do.
 */
export function servicesFor(env?: Record<string, unknown>): Services {
    if (!env) {
        nodeServices ??= createServices(readRuntimeEnv());
        return nodeServices;
    }
    const hit = cache.get(env);
    if (hit) return hit;
    const built = createServices(readRuntimeEnv(env));
    cache.set(env, built);
    return built;
}

