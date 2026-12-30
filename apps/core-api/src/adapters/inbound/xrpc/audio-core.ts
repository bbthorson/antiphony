import { Hono } from 'hono';
import { z } from 'zod';
import { XRPC_NSID } from 'shared/nsid';
import {
    RecheckRemoteSpaceRequestSchema,
    RegisterRemotePostRequestSchema,
    ReprocessRemotePostRequestSchema,
    UnregisterRemotePostRequestSchema,
} from 'shared/types/remote-posts';
import { RegisterTenantRequestSchema } from 'shared/types/tenants';
import { RedriveProcessingRequestSchema } from 'shared/types/processing-health';
import { rateLimit, RATE_LIMITS, actingActorKey } from '../../../middleware/rate-limit.js';
import {
    markTenantRegistered,
    requireAllowedDid,
    requireAuth,
    requireServiceToken,
} from '../../../middleware/auth.js';
import { servicesFor } from '../../../composition.js';
import { getOriginAppId } from '../../../lib/origin-app.js';
import { runIdempotent } from '../../../lib/idempotent-create.js';
import { audioPlaybackUrl, signedAudioPlaybackUrl } from '../../../lib/audio-url.js';
import { blobObjectPath } from '../../../lib/blob-path.js';
import { blobSpaceOf } from '../../../lib/blob-space.js';
import { asRenditionFormat, RENDITION_FORMAT_NAMES } from '../../../lib/rendition-path.js';
import { serveAudio } from '../audio-read-operation.js';
import { SERVICE_INFO } from '../../../lib/service-info.js';
import { serviceDidDocument } from '../../../lib/service-did-document.js';
import { deploymentClassesServed, dispatchProcessing } from '../../../lib/audio-processing.js';
import { xrpcError } from './errors.js';
import { parseInput, xrpcBodyLimit } from './helpers.js';
import {
    MAX_AUDIO_UPLOAD_SIZE,
    normalizeAudioMimeType,
    storeUploadedAudio,
    type HostedSpaceUploadHooks,
} from '../audio-upload-operation.js';
import {
    GetRemotePostQuerySchema,
    GetRemotePostsQuerySchema,
    ListRemotePostsQuerySchema,
    getRemotePost,
    getRemotePosts,
    listRemotePosts,
    recheckRemoteSpace,
    registerRemotePost,
    reprocessRemotePost,
    unregisterRemotePost,
} from '../remote-post-operations.js';

export const GetPlaybackUrlQuerySchema = z.object({
    cid: z.string().min(1).max(512),
});

export const GetAudioQuerySchema = z.object({
    cid: z.string().min(1).max(512),
    // Narrowed through the same closed set as the audio proxy's `format`, so a
    // new rendition format needs no change here.
    format: z
        .string()
        .max(32)
        .optional()
        .transform((value, ctx) => {
            if (value === undefined) return undefined;
            const format = asRenditionFormat(value);
            if (!format) {
                ctx.addIssue({
                    code: 'custom',
                    message: `Unsupported format. Supported: ${RENDITION_FORMAT_NAMES.join(', ')}`,
                });
                return z.NEVER;
            }
            return format;
        }),
});

export interface AudioCoreRouteOptions {
    /**
     * Optional Layer 2 callbacks for legacy hosted-space uploads on
     * `dev.antiphony.audio.uploadAudio`. Kept injectable so Layer 1 never
     * imports from `appview/`.
     */
    hostedSpaceHooks?: (env: Record<string, unknown> | undefined) => HostedSpaceUploadHooks;
}

/**
 * Layer 1 (flat, unopinionated core audio processing) XRPC routes.
 * Zero dependencies on Layer 2 threading, hosted posts, custodial DIDs, or Spaces.
 */
export function registerAudioCoreRoutes(app: Hono, opts: AudioCoreRouteOptions = {}): void {
    // -----------------------------------------------------------------------
    // Query: dev.antiphony.audio.getPlaybackUrl
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetPlaybackUrl}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const parsed = parseInput(c, GetPlaybackUrlQuerySchema, { cid: c.req.query('cid') });
            if (!parsed.ok) return parsed.response;

            // Tenancy-scoped by construction: the blob path is built from the
            // credential's `originAppId`, so a cid from another tenant resolves
            // to a path this caller's app never wrote.
            const originAppId = getOriginAppId(c);
            const { cid } = parsed.value;
            const objectPath = blobObjectPath(originAppId, cid);
            // Audio stored in a space plays only from a signed, expiring URL.
            // Checked directly against R2 blob metadata (Layer 1) rather than
            // reaching into Layer 2 hosted-post dependencies.
            const stored = objectPath
                ? await servicesFor(c.env as Record<string, unknown> | undefined).storage.stat(objectPath)
                : null;
            const isPrivate = !!(stored && blobSpaceOf(stored.metadata));
            const url = isPrivate
                ? await signedAudioPlaybackUrl(originAppId, cid)
                : audioPlaybackUrl(originAppId, cid);
            if (!url) {
                return c.json(
                    xrpcError('RecordNotFound', `No playable audio for cid: ${parsed.value.cid}`),
                    404,
                );
            }
            return c.json({ url });
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.audio.getAudio
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetAudio}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const parsed = parseInput(c, GetAudioQuerySchema, {
                cid: c.req.query('cid'),
                format: c.req.query('format'),
            });
            if (!parsed.ok) return parsed.response;

            const { cid, format } = parsed.value;
            const notFound = () =>
                c.json(
                    xrpcError(
                        'RecordNotFound',
                        format ? `No ${format} rendition available for cid: ${cid}` : `No audio for cid: ${cid}`,
                    ),
                    404,
                );
            const objectPath = blobObjectPath(getOriginAppId(c), cid);
            if (!objectPath) return notFound();

            return serveAudio(c, {
                services: servicesFor(c.env as Record<string, unknown> | undefined),
                objectPath,
                format: format ?? null,
                access: { kind: 'tenant' },
                notFound,
                forbidden: notFound,
            });
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.audio.listRemotePosts
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.ListRemotePosts}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const parsed = parseInput(c, ListRemotePostsQuerySchema, {
                repo: c.req.query('repo'),
                space: c.req.query('space'),
                kind: c.req.query('kind'),
                limit: c.req.query('limit'),
                cursor: c.req.query('cursor'),
            });
            if (!parsed.ok) return parsed.response;
            return c.json(
                await listRemotePosts(c.env as Record<string, unknown> | undefined, getOriginAppId(c), parsed.value),
            );
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.audio.getRemotePosts
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetRemotePosts}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const uris = c.req.queries('uris');
            const result = GetRemotePostsQuerySchema.safeParse({ uris });
            if (!result.success) {
                const detail = result.error.issues
                    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
                    .join('; ');
                return c.json(xrpcError('InvalidRequest', detail), 400);
            }
            return c.json(
                await getRemotePosts(c.env as Record<string, unknown> | undefined, getOriginAppId(c), result.data.uris),
            );
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.audio.getRemotePost
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetRemotePost}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const parsed = parseInput(c, GetRemotePostQuerySchema, { uri: c.req.query('uri') });
            if (!parsed.ok) return parsed.response;
            return c.json(
                await getRemotePost(c.env as Record<string, unknown> | undefined, getOriginAppId(c), parsed.value.uri),
            );
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.tenant.getProcessingHealth
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetProcessingHealth}`,
        rateLimit(RATE_LIMITS.read),
        requireServiceToken(),
        async (c) =>
            c.json(
                await servicesFor(c.env as Record<string, unknown> | undefined).processingHealthService.getHealth(
                    getOriginAppId(c),
                ),
            ),
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.tenant.redriveProcessing
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.RedriveProcessing}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(4 * 1024),
        async (c) => {
            const parsed = parseInput(c, RedriveProcessingRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;
            const env = c.env as Record<string, unknown> | undefined;
            const originAppId = getOriginAppId(c);
            const { dispatch, stages } = await servicesFor(env).processingHealthService.redrive(
                originAppId,
                parsed.value.id,
                { retryFailed: parsed.value.retryFailed },
            );
            if (dispatch) await dispatchProcessing(originAppId, parsed.value.id, env);
            return c.json({ dispatched: dispatch, stages });
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.audio.registerPost
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.RegisterPost}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(64 * 1024),
        async (c) => {
            const parsed = parseInput(c, RegisterRemotePostRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;
            const { view } = await registerRemotePost(
                c.env as Record<string, unknown> | undefined,
                getOriginAppId(c),
                parsed.value,
            );
            return c.json(view);
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.audio.reprocessRemotePost
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.ReprocessRemotePost}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(8 * 1024),
        async (c) => {
            const parsed = parseInput(c, ReprocessRemotePostRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;
            const { uri, processing } = parsed.value;
            return c.json(
                await reprocessRemotePost(c.env as Record<string, unknown> | undefined, getOriginAppId(c), uri, processing),
            );
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.audio.unregisterPost
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.UnregisterPost}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(8 * 1024),
        async (c) => {
            const parsed = parseInput(c, UnregisterRemotePostRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;
            return c.json(
                await unregisterRemotePost(c.env as Record<string, unknown> | undefined, getOriginAppId(c), parsed.value.uri),
            );
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.audio.recheckRemoteSpace
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.RecheckRemoteSpace}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(32 * 1024),
        async (c) => {
            const parsed = parseInput(c, RecheckRemoteSpaceRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;
            return c.json(
                await recheckRemoteSpace(c.env as Record<string, unknown> | undefined, getOriginAppId(c), parsed.value),
            );
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.server.describeServer (public)
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.DescribeServer}`,
        rateLimit(RATE_LIMITS.read),
        async (c) => {
            const doc = await serviceDidDocument();
            return c.json({
                service: 'antiphony-core-api',
                version: SERVICE_INFO.version,
                status: 'ok' as const,
                ...(doc ? { did: doc.id } : {}),
                processing: deploymentClassesServed(),
            });
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.audio.uploadAudio
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.UploadAudio}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireAuth(),
        rateLimit(RATE_LIMITS.hourly, { keyBy: actingActorKey }),
        xrpcBodyLimit(MAX_AUDIO_UPLOAD_SIZE),
        async (c) => {
            const uid = c.get('viewerUid')!;
            return runIdempotent<Response>(
                c,
                uid,
                XRPC_NSID.UploadAudio,
                {
                    replay: (body) => c.json(body as object),
                    inFlight: () =>
                        c.json(
                            xrpcError('Conflict', 'An earlier request with the same idempotency key is still in flight'),
                            409,
                        ),
                },
                async () => {
                    const bytes = Buffer.from(await c.req.arrayBuffer());
                    if (bytes.byteLength === 0) {
                        return {
                            created: false,
                            response: c.json(xrpcError('InvalidRequest', 'Request body must not be empty'), 400),
                        };
                    }
                    const mimeType = normalizeAudioMimeType(c.req.header('content-type'));
                    if (!mimeType) {
                        return {
                            created: false,
                            response: c.json(xrpcError('InvalidRequest', 'Content-Type header is required'), 400),
                        };
                    }
                    const env = c.env as Record<string, unknown> | undefined;
                    const data = await storeUploadedAudio({
                        originAppId: getOriginAppId(c),
                        bytes,
                        mimeType,
                        spaceType: c.req.query('spaceType') ?? null,
                        skey: c.req.query('skey') ?? null,
                        spaceAuthority: c.req.query('spaceAuthority') ?? null,
                        remoteSpace: c.req.query('remoteSpace') ?? null,
                        services: servicesFor(env),
                        ...(opts.hostedSpaceHooks ? { hostedSpaceHooks: opts.hostedSpaceHooks(env) } : {}),
                    });
                    return { created: true, body: data, response: c.json(data) };
                },
            );
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.tenant.register
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.RegisterTenant}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireAllowedDid(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(4 * 1024),
        async (c) => {
            const rawBody = await c.req.text();
            let body: unknown = {};
            if (rawBody.trim().length > 0) {
                try {
                    body = JSON.parse(rawBody);
                } catch {
                    return c.json(xrpcError('InvalidRequest', 'Request body must be valid JSON'), 400);
                }
            }
            const parsed = parseInput(c, RegisterTenantRequestSchema, body);
            if (!parsed.ok) return parsed.response;

            const did = getOriginAppId(c);
            const view = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).tenantService.register({
                did,
                ...(parsed.value.displayName !== undefined ? { displayName: parsed.value.displayName } : {}),
                ...(parsed.value.webhookUrl !== undefined ? { webhookUrl: parsed.value.webhookUrl } : {}),
            });
            markTenantRegistered(did);
            return c.json(view);
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.tenant.getRegistration
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetTenantRegistration}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const view = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).tenantService.get(getOriginAppId(c));
            return c.json(view);
        },
    );
}
