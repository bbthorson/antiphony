import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { XRPC_NSID } from 'shared/nsid';
import {
    CreateAudioPostRequestSchema,
    DeleteSpaceXrpcRequestSchema,
    EraseAuthorXrpcRequestSchema,
    PatchAudioPostRequestSchema,
    PutSpaceXrpcRequestSchema,
    RegisterDidXrpcRequestSchema,
    UnregisterDidXrpcRequestSchema,
} from 'shared/api-codecs';
import { GetPostsQuerySchema, PostKindSchema } from 'shared/types/audio';
import { DeletePostRequestSchema } from 'shared/types/deletion';
import { DidStringSchema } from 'shared/types/dids';
import { ScopedSpaceKeySchema } from 'shared/types/spaces';
import { ServiceError } from 'shared/errors';
import {
    RecheckRemoteSpaceRequestSchema,
    RegisterRemotePostRequestSchema,
    RemotePostUriSchema,
    ReprocessRemotePostRequestSchema,
    UnregisterRemotePostRequestSchema,
} from 'shared/types/remote-posts';
import { RegisterTenantRequestSchema } from 'shared/types/tenants';
import { RedriveProcessingRequestSchema } from 'shared/types/processing-health';
import { parsePostUri, postUriOf } from '@antiphony/core/services/audio-posts';
import { normalizeAtUri } from '@antiphony/core/services/space-uri';
import { REMOTE_POST_DELETED, REMOTE_POST_NOT_FOUND } from '@antiphony/core/services/remote-posts';
import { rateLimit, RATE_LIMITS, actingActorKey, readCallerKey } from '../../../middleware/rate-limit.js';
import {
    markTenantRegistered,
    optionalTenantOrServiceAuth,
    requireAllowedDid,
    requireAuth,
    requireServiceToken,
} from '../../../middleware/auth.js';
import { servicesFor } from '../../../composition.js';
import { getOriginAppId } from '../../../lib/origin-app.js';
import { runIdempotent } from '../../../lib/idempotent-create.js';
import { getAppDid } from '../../../lib/app-did.js';
import { audioPlaybackUrl, signedAudioPlaybackUrl } from '../../../lib/audio-url.js';
import { blobObjectPath } from '../../../lib/blob-path.js';
import { asRenditionFormat, RENDITION_FORMAT_NAMES } from '../../../lib/rendition-path.js';
import { serveAudio } from '../audio-read-operation.js';
import { SERVICE_INFO } from '../../../lib/service-info.js';
import { serviceDidDocument } from '../../../lib/service-did-document.js';
import { spacesReadiness } from '../../../lib/spaces-readiness.js';
import {
    resolveInitialProcessing,
    hasPendingStage,
    dispatchProcessing,
    deploymentClassesServed,
} from '../../../lib/audio-processing.js';
import { xrpcError, xrpcErrorHandler, xrpcSymbol } from './errors.js';
import {
    MAX_AUDIO_UPLOAD_SIZE,
    normalizeAudioMimeType,
    storeUploadedAudio,
} from '../audio-upload-operation.js';
import {
    GetRemotePostQuerySchema,
    GetRemotePostsQuerySchema,
    GetRemoteThreadQuerySchema,
    ListRemotePostsQuerySchema,
    getRemotePost,
    getRemotePosts,
    getRemoteThread,
    listRemotePosts,
    recheckRemoteSpace,
    registerRemotePost,
    reprocessRemotePost,
    unregisterRemotePost,
} from '../remote-post-operations.js';

/**
 * The XRPC inbound adapter, mounted at `/xrpc/*`
 * (specs/xrpc-and-atproto-lex-strategy.md §4–5).
 *
 * XRPC is plain HTTP — `GET /xrpc/<nsid>` for a query, `POST /xrpc/<nsid>` for
 * a procedure — over the domain services in `@antiphony/core`. Every handler
 * delegates to a domain service; nothing reaches past it to storage directly.
 *
 * Authentication uses AT Protocol inter-service JWTs (`Authorization: Bearer <jwt>`
 * with `lxm` = method NSID), verified by `requireAllowedDid`,
 * `requireServiceToken`, `requireAuth`, or `optionalTenantOrServiceAuth`
 * (`middleware/auth.ts`). `originAppId` is derived from the verified `iss` DID
 * and never from a request parameter.
 *
 * ## The lexicon documents are the contract
 *
 * Each method below has a lexicon document under `lexicons/dev/antiphony/`
 * with shared view and request shapes in `defs.json`. The lexicon-parity
 * oracle in `@antiphony/shared` holds the Zod schemas to those definitions,
 * `npm run test:lexicons` validates the documents themselves, and
 * `lexicon-params.test.ts` compares each query's parameters with the schemas
 * below.
 */

/** Registered so `c.req.query()` parsing stays declarative and consistent. */
export const GetPostQuerySchema = z.object({
    id: z.string().min(1).max(512),
});

export const GetThreadQuerySchema = z.object({
    id: z.string().min(1).max(512).optional(),
    parentUri: RemotePostUriSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
});

export const ListPostsQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().min(1).max(512).optional(),
    kind: PostKindSchema.optional(),
    rootAuthor: z.string().min(1).max(512).optional(),
    excludeSpaceType: ScopedSpaceKeySchema.shape.type.optional(),
});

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

export const GetDidQuerySchema = z.object({
    did: DidStringSchema,
});

export const ListDidsQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(2048).optional(),
});

/**
 * `reprocessPost` takes the post id in the body alongside the processing
 * opt-in, rather than as a query parameter: it is a procedure, and a procedure's
 * input is its body. This is the one place the XRPC surface is shaped
 * differently from its REST counterpart (`PATCH /api/v1/posts/{postId}`, where
 * the id is a path segment).
 */
const ReprocessBodySchema = PatchAudioPostRequestSchema.extend({
    id: z.string().min(1).max(512),
});

/**
 * The rkey (post id) at the tail of a post `at://` uri — the inverse of
 * `buildPostUri`, and the pagination cursor for a thread page.
 */
function rkeyFromUri(uri: string): string {
    return uri.slice(uri.lastIndexOf('/') + 1);
}

/**
 * Parse a query string or a procedure's body against a schema, answering in
 * the XRPC dialect on failure. Returns the parsed value, or a `Response` to
 * return as-is.
 */
function parseInput<T extends z.ZodTypeAny>(
    c: Context,
    schema: T,
    raw: unknown,
): { ok: true; value: z.infer<T> } | { ok: false; response: Response } {
    const result = schema.safeParse(raw);
    if (result.success) return { ok: true, value: result.data };
    // XRPC has no `issues` field, so the offending parameters go in the message
    // — otherwise the caller gets "InvalidRequest" with nothing to act on.
    const detail = result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
    return {
        ok: false,
        response: c.json(xrpcError('InvalidRequest', detail), 400),
    };
}

/**
 * The body limit for a procedure, refused in the XRPC dialect. The sizes are
 * the REST twins' (`rest/remote-posts.ts`), so a body one surface accepts the
 * other does too.
 */
function xrpcBodyLimit(maxSize: number) {
    return bodyLimit({
        maxSize,
        onError: (c) => c.json(xrpcError(xrpcSymbol(413), 'Request body too large'), 413),
    });
}

export function xrpcRoute(): Hono {
    const app = new Hono();

    // The XRPC error dialect. Mounted here rather than on the parent app so
    // REST keeps its own envelope; Hono routes throws from these routes (and
    // from the middleware below) to this handler.
    app.onError(xrpcErrorHandler);

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.audio.getPost
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetPost}`,
        rateLimit(RATE_LIMITS.readAggregate),
        optionalTenantOrServiceAuth(XRPC_NSID.GetPost),
        rateLimit(RATE_LIMITS.read, { keyBy: readCallerKey }),
        async (c) => {
            const parsed = parseInput(c, GetPostQuerySchema, { id: c.req.query('id') });
            if (!parsed.ok) return parsed.response;

            const env = c.env as Record<string, unknown> | undefined;
            const services = servicesFor(env);
            const originAppId = c.get('originAppId');

            if (originAppId) {
                const view = await services.audioPostService.getPostView(
                    originAppId,
                    parsed.value.id,
                    c.get('viewerUid'),
                );
                if (!view) {
                    const deleted = await services.postDeletionService?.getDeletedPost(originAppId, parsed.value.id);
                    if (deleted) {
                        return c.json(xrpcError('PostDeleted', `Post deleted: ${parsed.value.id}`), 410);
                    }
                    return c.json(xrpcError('RecordNotFound', `Post not found: ${parsed.value.id}`), 404);
                }
                return c.json(view);
            }

            // Public or ATProto inter-service caller: flat (non-space) posts only.
            const record = await services.audioPostService.getPublicPostRecord(parsed.value.id);
            if (!record) {
                return c.json(xrpcError('RecordNotFound', `Post not found: ${parsed.value.id}`), 404);
            }
            const view = await services.audioPostService.hydratePublicPost(record);
            if (!view) {
                return c.json(xrpcError('RecordNotFound', `Post not found: ${parsed.value.id}`), 404);
            }
            return c.json(view);
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.audio.getPosts
    // -----------------------------------------------------------------------
    // The batch twin of getPost for a tenant that keeps its own list of post
    // ids. Tenant-only: unlike getPost there is no public projection, so a
    // service token is required; the acting actor stays optional, and a
    // viewer-less read gets the signed-out viewer state.
    app.get(
        `/${XRPC_NSID.GetPosts}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            // An array parameter is the name repeated: `?ids=…&ids=…`.
            const parsed = parseInput(c, GetPostsQuerySchema, { ids: c.req.queries('ids') });
            if (!parsed.ok) return parsed.response;
            const posts = await servicesFor(c.env as Record<string, unknown> | undefined).audioPostService.getPostViews(
                getOriginAppId(c),
                parsed.value.ids,
                c.get('viewerUid'),
            );
            return c.json({ posts });
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.audio.getThread
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetThread}`,
        rateLimit(RATE_LIMITS.readAggregate),
        optionalTenantOrServiceAuth(XRPC_NSID.GetThread),
        rateLimit(RATE_LIMITS.read, { keyBy: readCallerKey }),
        async (c) => {
            const parsed = parseInput(c, GetThreadQuerySchema, {
                id: c.req.query('id'),
                parentUri: c.req.query('parentUri'),
                limit: c.req.query('limit'),
                cursor: c.req.query('cursor'),
            });
            if (!parsed.ok) return parsed.response;

            const { id, parentUri, limit, cursor } = parsed.value;
            if ((id === undefined) === (parentUri === undefined)) {
                return c.json(xrpcError('InvalidRequest', 'Provide exactly one of `id` or `parentUri`'), 400);
            }

            const env = c.env as Record<string, unknown> | undefined;
            const services = servicesFor(env);
            const originAppId = c.get('originAppId');

            if (parentUri !== undefined) {
                if (!originAppId) {
                    return c.json(xrpcError('AuthenticationRequired', '`parentUri` requires tenant authentication'), 401);
                }
                const viewerUid = c.get('viewerUid');
                const hostedParent = await services.audioPostService.getPostViewByUri(originAppId, parentUri, viewerUid);
                if (hostedParent) {
                    const replies = await services.audioPostService.getReplies(originAppId, hostedParent.uri, viewerUid, {
                        limit,
                        cursorId: cursor,
                    });
                    const nextCursor =
                        replies.length > 0 && replies.length === limit
                            ? rkeyFromUri(replies[replies.length - 1].uri)
                            : undefined;
                    return c.json({
                        parent: hostedParent,
                        replies,
                        ...(nextCursor ? { cursor: nextCursor } : {}),
                    });
                }

                const parsedUri = parsePostUri(parentUri);
                if (parsedUri) {
                    const deletedHosted = await services.postDeletionService?.getDeletedPost(originAppId, parsedUri.id);
                    if (deletedHosted && normalizeAtUri(deletedHosted.uri) === parentUri) {
                        return c.json(xrpcError('PostDeleted', `Post deleted: ${parentUri}`), 410);
                    }
                }

                let remoteRow;
                try {
                    remoteRow = await services.remotePostService.get(originAppId, parentUri);
                } catch (err) {
                    if (err instanceof ServiceError && err.code === REMOTE_POST_DELETED) {
                        return c.json(xrpcError('PostDeleted', `Post deleted: ${parentUri}`), 410);
                    }
                    if (err instanceof ServiceError && err.code === REMOTE_POST_NOT_FOUND) {
                        return c.json(xrpcError('RecordNotFound', `Post not found: ${parentUri}`), 404);
                    }
                    throw err;
                }

                const [[remoteParent], replies] = await Promise.all([
                    services.remotePostService.hydrate(originAppId, [remoteRow]),
                    services.audioPostService.getReplies(originAppId, parentUri, viewerUid, {
                        limit,
                        cursorId: cursor,
                    }),
                ]);
                const nextCursor =
                    replies.length > 0 && replies.length === limit
                        ? rkeyFromUri(replies[replies.length - 1].uri)
                        : undefined;
                return c.json({
                    ...(remoteParent ? { remoteParent } : {}),
                    replies,
                    ...(nextCursor ? { cursor: nextCursor } : {}),
                });
            }

            const postId = id!;
            if (originAppId) {
                const viewerUid = c.get('viewerUid');
                // Resolve the parent first, for the same two reasons as the REST
                // thread route: the reply query keys on the parent's `at://` uri,
                // and a missing parent must read as 404 rather than an empty list.
                const parent = await services.audioPostService.getPostView(originAppId, postId, viewerUid);
                if (!parent) {
                    const deleted = await services.postDeletionService?.getDeletedPost(originAppId, postId);
                    if (deleted) {
                        return c.json(xrpcError('PostDeleted', `Post deleted: ${postId}`), 410);
                    }
                    return c.json(xrpcError('RecordNotFound', `Post not found: ${postId}`), 404);
                }

                const replies = await services.audioPostService.getReplies(originAppId, parent.uri, viewerUid, {
                    limit,
                    cursorId: cursor,
                });

                const nextCursor =
                    replies.length > 0 && replies.length === limit
                        ? rkeyFromUri(replies[replies.length - 1].uri)
                        : undefined;
                return c.json({
                    parent,
                    replies,
                    // Only a full, non-empty page can have a next one behind it.
                    ...(nextCursor ? { cursor: nextCursor } : {}),
                });
            }

            // Public or ATProto inter-service caller: flat parent + flat replies only.
            const parentRecord = await services.audioPostService.getPublicPostRecord(postId);
            if (!parentRecord) {
                return c.json(xrpcError('RecordNotFound', `Post not found: ${postId}`), 404);
            }
            const parent = await services.audioPostService.hydratePublicPost(parentRecord);
            if (!parent) {
                return c.json(xrpcError('RecordNotFound', `Post not found: ${postId}`), 404);
            }
            const replies = await services.audioPostService.getPublicReplies(parentRecord.originAppId, parent.uri, {
                limit,
                cursorId: cursor,
            });
            const nextCursor =
                replies.length > 0 && replies.length === limit
                    ? rkeyFromUri(replies[replies.length - 1].uri)
                    : undefined;
            return c.json({
                parent,
                replies,
                ...(nextCursor ? { cursor: nextCursor } : {}),
            });
        },
    );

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
            // Audio stored in a space plays only from a signed, expiring URL
            // (specs/spaces.md). The caller is the tenant, which is the space's
            // managing app: deciding who may listen is its job, and asking here
            // is that decision. A blob that isn't stored at all gets the plain
            // URL, as before; the proxy 404s it.
            const stored = await servicesFor(c.env as Record<string, unknown> | undefined).audioPostDeps.getBlobSpace(
                originAppId,
                cid,
            );
            const url = stored?.space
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
    // The tenant reading its own bytes with its own service auth
    // (specs/playback-signing-with-service-did.md § 5), so servers never pass a
    // browser's signed playback URL around. Shares the proxy's read path
    // (audio-read-operation.ts): renditions, ranges and transcoding behave the
    // same, and only the access decision differs.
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
            // Tenancy-scoped by construction, as for getPlaybackUrl: the path
            // is built from the credential's `originAppId`, so a cid stored by
            // another tenant resolves to a path this caller's app never wrote.
            // That is also why it may read audio in a space: the tenant is the
            // space's managing app, and this request is its own decision.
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
            // `{ posts, cursor? }`: `cursor` is left out on the last page, as
            // atproto lists do, rather than sent as null.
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
            // An array parameter is the name repeated: `?uris=…&uris=…`.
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
            // Not registered is `RemotePostNotFound` (404), removed is
            // `RemotePostDeleted` (410): thrown by the service, named in `onError`.
            return c.json(
                await getRemotePost(c.env as Record<string, unknown> | undefined, getOriginAppId(c), parsed.value.uri),
            );
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.audio.getRemoteThread
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetRemoteThread}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const parsed = parseInput(c, GetRemoteThreadQuerySchema, {
                root: c.req.query('root'),
                space: c.req.query('space'),
                limit: c.req.query('limit'),
                cursor: c.req.query('cursor'),
            });
            if (!parsed.ok) return parsed.response;
            const page = await getRemoteThread(c.env as Record<string, unknown> | undefined, getOriginAppId(c), parsed.value);
            // The atproto list shape: `root` and `cursor` are left out when
            // there is nothing to say, rather than sent as null as REST does.
            return c.json({
                ...(page.root ? { root: page.root } : {}),
                replies: page.replies,
                ...(page.nextCursor ? { cursor: page.nextCursor } : {}),
            });
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.tenant.getStats
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetStats}`,
        // Tenant-level and viewer-less: the service token names the tenant, and
        // an acting actor, if one is sent, is ignored. The read limit is keyed
        // by client IP, as the spec has it, since there is no actor to key on.
        rateLimit(RATE_LIMITS.read),
        requireServiceToken(),
        async (c) => c.json(await servicesFor(c.env as Record<string, unknown> | undefined).tenantStatsService.getStats(getOriginAppId(c))),
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.tenant.getProcessingHealth
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetProcessingHealth}`,
        // Tenant-level and viewer-less, exactly as getStats: the token names the
        // tenant, so no tenant's posts but its own can be asked about.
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
        // A service token, not an author: this is the operator's action, and it
        // must reach a post whose author the tenant cannot act as (a phone
        // caller's voicemail). It requests no stage the post did not already
        // request, which is what makes that safe to grant at tenant level.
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
    // Procedure: dev.antiphony.audio.createPost
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.CreatePost}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireAuth(),
        rateLimit(RATE_LIMITS.write, { keyBy: actingActorKey }),
        xrpcBodyLimit(256 * 1024),
        async (c) => {
            const uid = c.get('viewerUid')!;

            // `Idempotency-Key`, with REST's semantics (specs/xrpc-surface.md
            // D-5): the claim/save/release sequence is `runIdempotent`, shared
            // with REST. The scope keeps this surface's stored `{ uri, cid }`
            // apart from REST's `{ postId }` envelope when a caller sends one
            // key to both.
            return runIdempotent<Response>(
                c,
                uid,
                XRPC_NSID.CreatePost,
                {
                    replay: (body) => c.json(body as object),
                    inFlight: () =>
                        c.json(
                            xrpcError('Conflict', 'An earlier request with the same idempotency key is still in flight'),
                            409,
                        ),
                },
                async () => {
                    // A malformed body throws; `onError` renders it as InvalidRequest.
                    const raw: unknown = await c.req.json();
                    const parsed = parseInput(c, CreateAudioPostRequestSchema, raw);
                    if (!parsed.ok) {
                        return { created: false, response: parsed.response };
                    }

                    const { text, title, embed, reply, rootAuthorId, langs, selfLabels, processing, space, spaceAuthor, authority } = parsed.value;
                    const originAppId = getOriginAppId(c);
                    const initialProcessing = resolveInitialProcessing(originAppId, processing);

                    const created = await servicesFor(c.env as Record<string, unknown> | undefined).audioPostService.createPost({
                        originAppId,
                        authorId: uid,
                        authorDid: c.get('actingActorDid') ?? undefined,
                        text,
                        title,
                        embed,
                        reply,
                        rootAuthorId,
                        langs,
                        selfLabels,
                        processing: initialProcessing,
                        space,
                        spaceAuthor,
                        authority,
                    });

                    if (hasPendingStage(initialProcessing)) {
                        await dispatchProcessing(originAppId, created.id, c.env as Record<string, unknown> | undefined);
                    }

                    // `{ uri, cid }` — a StrongRef, the atproto convention for "what I
                    // just wrote" (cf. com.atproto.repo.createRecord). The REST route
                    // answers `{ postId }` instead; both name the same record, and the
                    // uri is built here rather than re-read so a create still costs one
                    // write and no extra read.
                    const body = { uri: postUriOf(created, getAppDid), cid: created.cid };
                    return { created: true, body, response: c.json(body) };
                },
            );
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.audio.reprocessPost
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.ReprocessPost}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireAuth(),
        rateLimit(RATE_LIMITS.write, { keyBy: actingActorKey }),
        xrpcBodyLimit(256 * 1024),
        async (c) => {
            const uid = c.get('viewerUid')!;

            const raw: unknown = await c.req.json();
            const parsed = parseInput(c, ReprocessBodySchema, raw);
            if (!parsed.ok) return parsed.response;

            const { id, processing } = parsed.value;
            const originAppId = getOriginAppId(c);

            const resolved = resolveInitialProcessing(originAppId, processing, {
                allowExistingTranscript: true,
            });
            if (!resolved) {
                return c.json(
                    xrpcError('InvalidRequest', 'Request must enable at least one processing stage'),
                    400,
                );
            }

            // Author check and persistence happen in the service, which throws
            // the 403/404/400 this adapter's `onError` renders.
            await servicesFor(c.env as Record<string, unknown> | undefined).audioPostService.setProcessing(originAppId, id, uid, resolved);

            if (hasPendingStage(resolved)) {
                await dispatchProcessing(originAppId, id, c.env as Record<string, unknown> | undefined);
            }

            const view = await servicesFor(c.env as Record<string, unknown> | undefined).audioPostService.getPostView(originAppId, id, uid);
            if (!view) {
                return c.json(xrpcError('RecordNotFound', `Post not found: ${id}`), 404);
            }
            return c.json(view);
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.audio.registerPost
    // -----------------------------------------------------------------------
    // The remote-post procedures are tenant-level, as their REST twins are: a
    // remote post has no author facet here, so a service token is enough and
    // an acting actor, if sent, only keys the burst limit.
    app.post(
        `/${XRPC_NSID.RegisterPost}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        // Room for a pushed space record, as on `PUT /api/v1/remote-posts`.
        xrpcBodyLimit(64 * 1024),
        async (c) => {
            const parsed = parseInput(c, RegisterRemotePostRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;
            // REST answers 201 for a first registration and 200 for a repeat or
            // an edit. XRPC has no created status, so every success is 200 and
            // `outcome` is not surfaced.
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
        // REST's DELETE has no body to limit; this one carries only a URI, so
        // it gets the smallest limit any remote-post route has.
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
    // Query: dev.antiphony.audio.listPosts
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.ListPosts}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireAuth(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const parsed = parseInput(c, ListPostsQuerySchema, {
                limit: c.req.query('limit'),
                cursor: c.req.query('cursor'),
                kind: c.req.query('kind'),
                rootAuthor: c.req.query('rootAuthor'),
                excludeSpaceType: c.req.query('excludeSpaceType'),
            });
            if (!parsed.ok) return parsed.response;

            const { limit, cursor, kind, rootAuthor, excludeSpaceType } = parsed.value;
            const originAppId = getOriginAppId(c);
            const uid = c.get('viewerUid')!;
            const { audioPostService } = servicesFor(c.env as Record<string, unknown> | undefined);

            const posts = rootAuthor
                ? await audioPostService.getRepliesByRootAuthor(originAppId, rootAuthor, uid, {
                      limit,
                      cursorId: cursor,
                      ...(excludeSpaceType ? { excludeSpaceType } : {}),
                  })
                : await audioPostService.getPostsForAuthor(originAppId, uid, uid, {
                      limit,
                      cursorId: cursor,
                      kind,
                      ...(excludeSpaceType ? { excludeSpaceType } : {}),
                  });

            const nextCursor =
                posts.length > 0 && posts.length === limit
                    ? rkeyFromUri(posts[posts.length - 1].uri)
                    : undefined;

            return c.json({
                posts,
                ...(nextCursor ? { cursor: nextCursor } : {}),
            });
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
                    const data = await storeUploadedAudio({
                        originAppId: getOriginAppId(c),
                        bytes,
                        mimeType,
                        spaceType: c.req.query('spaceType') ?? null,
                        skey: c.req.query('skey') ?? null,
                        spaceAuthority: c.req.query('spaceAuthority') ?? null,
                        remoteSpace: c.req.query('remoteSpace') ?? null,
                        services: servicesFor(c.env as Record<string, unknown> | undefined),
                    });
                    return { created: true, body: data, response: c.json(data) };
                },
            );
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.audio.deletePost
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.DeletePost}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(4 * 1024),
        async (c) => {
            const parsed = parseInput(c, DeletePostRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;

            const { id, replies } = parsed.value;
            const result = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).postDeletionService.deletePost(getOriginAppId(c), id, replies);
            if (!result) {
                return c.json(xrpcError('RecordNotFound', `Post not found: ${id}`), 404);
            }
            return c.json(result);
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.audio.eraseAuthor
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.EraseAuthor}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: (c) => c.get('originAppId') ?? null }),
        xrpcBodyLimit(4 * 1024),
        async (c) => {
            const parsed = parseInput(c, EraseAuthorXrpcRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;

            const { authorId, replies, limit } = parsed.value;
            const result = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).postDeletionService.eraseAuthor(getOriginAppId(c), authorId, replies, limit);
            return c.json(result);
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.space.getSpace
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetSpace}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const parsed = parseInput(c, ScopedSpaceKeySchema, {
                type: c.req.query('type'),
                skey: c.req.query('skey'),
                authority: c.req.query('authority'),
            });
            if (!parsed.ok) return parsed.response;

            const view = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).spaceService.getSpace(getOriginAppId(c), parsed.value);
            return c.json(view);
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.space.putSpace
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.PutSpace}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(16 * 1024),
        async (c) => {
            // A space's audio plays only from URLs signed with the service
            // key, so without a working service identity a space would hold
            // audio nobody could play. Refuse before storing anything.
            const readiness = await spacesReadiness();
            if (readiness.status !== 'ready') {
                throw new ServiceError(
                    `Spaces are unavailable: ${readiness.reason}`,
                    503,
                    undefined,
                    'SPACES_UNAVAILABLE',
                );
            }
            const parsed = parseInput(c, PutSpaceXrpcRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;

            const { type, skey, authority, readPolicy, writePolicy, managingAppEndpoint } = parsed.value;
            const view = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).spaceService.putSpace({
                originAppId: getOriginAppId(c),
                key: { type, skey, ...(authority !== undefined ? { authority } : {}) },
                readPolicy,
                writePolicy,
                ...(managingAppEndpoint ? { managingAppEndpoint } : {}),
            });
            return c.json(view);
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.space.deleteSpace
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.DeleteSpace}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(4 * 1024),
        async (c) => {
            const parsed = parseInput(c, DeleteSpaceXrpcRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;

            const deleted = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).spaceService.deleteSpace(getOriginAppId(c), parsed.value);
            return c.json({ deleted });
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

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.tenant.registerDid
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.RegisterDid}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(4 * 1024),
        async (c) => {
            const parsed = parseInput(c, RegisterDidXrpcRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;

            const { did, role, subjectRef } = parsed.value;
            const { view } = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).didRegistryService.register({
                originAppId: getOriginAppId(c),
                did,
                role,
                ...(subjectRef !== undefined ? { subjectRef } : {}),
            });
            return c.json(view);
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.tenant.getDid
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.GetDid}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const parsed = parseInput(c, GetDidQuerySchema, { did: c.req.query('did') });
            if (!parsed.ok) return parsed.response;

            const view = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).didRegistryService.get(getOriginAppId(c), parsed.value.did);
            return c.json(view);
        },
    );

    // -----------------------------------------------------------------------
    // Query: dev.antiphony.tenant.listDids
    // -----------------------------------------------------------------------
    app.get(
        `/${XRPC_NSID.ListDids}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
            const parsed = parseInput(c, ListDidsQuerySchema, {
                limit: c.req.query('limit'),
                cursor: c.req.query('cursor'),
            });
            if (!parsed.ok) return parsed.response;

            const { limit, cursor } = parsed.value;
            const page = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).didRegistryService.list(getOriginAppId(c), {
                limit,
                ...(cursor ? { cursor } : {}),
            });
            return c.json({
                dids: page.items,
                ...(page.nextCursor ? { cursor: page.nextCursor } : {}),
            });
        },
    );

    // -----------------------------------------------------------------------
    // Procedure: dev.antiphony.tenant.unregisterDid
    // -----------------------------------------------------------------------
    app.post(
        `/${XRPC_NSID.UnregisterDid}`,
        rateLimit(RATE_LIMITS.writeAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.burst, { keyBy: actingActorKey }),
        xrpcBodyLimit(4 * 1024),
        async (c) => {
            const parsed = parseInput(c, UnregisterDidXrpcRequestSchema, await c.req.json());
            if (!parsed.ok) return parsed.response;

            const deleted = await servicesFor(
                c.env as Record<string, unknown> | undefined,
            ).didRegistryService.unregister(getOriginAppId(c), parsed.value.did);
            return c.json({ deleted });
        },
    );

    return app;
}
