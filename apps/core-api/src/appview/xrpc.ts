import type { Hono } from 'hono';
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
import { NotFoundError, ServiceError } from 'shared/errors';
import { RemotePostUriSchema } from 'shared/types/remote-posts';
import { parsePostUri, postUriOf } from '@antiphony/core/appview/services/audio-posts';
import { normalizeAtUri } from '@antiphony/core/services/space-uri';
import { REMOTE_POST_DELETED, REMOTE_POST_NOT_FOUND } from '@antiphony/core/services/remote-posts';
import { rateLimit, RATE_LIMITS, actingActorKey, readCallerKey } from '../middleware/rate-limit.js';
import { optionalTenantOrServiceAuth, requireAuth, requireServiceToken } from '../middleware/auth.js';
import { servicesFor } from '../composition.js';
import { getOriginAppId } from '../lib/origin-app.js';
import { runIdempotent } from '../lib/idempotent-create.js';
import { getAppDid } from '../lib/app-did.js';
import { spacesReadiness } from '../lib/spaces-readiness.js';
import {
    dispatchProcessing,
    hasPendingStage,
    resolveInitialProcessing,
} from '../lib/audio-processing.js';
import type { HostedSpaceUploadHooks } from '../adapters/inbound/audio-upload-operation.js';
import { xrpcError } from '../adapters/inbound/xrpc/errors.js';
import { parseInput, xrpcBodyLimit } from '../adapters/inbound/xrpc/helpers.js';
import { GetRemoteThreadQuerySchema, getRemoteThread } from './remote-thread-operations.js';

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

export const GetDidQuerySchema = z.object({
    did: DidStringSchema,
});

export const ListDidsQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(2048).optional(),
});

const ReprocessBodySchema = PatchAudioPostRequestSchema.extend({
    id: z.string().min(1).max(512),
});

function rkeyFromUri(uri: string): string {
    return uri.slice(uri.lastIndexOf('/') + 1);
}

/**
 * Layer 2 callbacks passed into Layer 1's `uploadAudio` handler so hosted Space
 * validation and custodial DID checks stay strictly inside `appview/`.
 */
export function appViewUploadHooks(env: Record<string, unknown> | undefined): HostedSpaceUploadHooks {
    return {
        async isHostedAuthority(originAppId, did) {
            if (did === getAppDid(originAppId)) return true;
            try {
                await servicesFor(env).didRegistryService.get(originAppId, did);
                return true;
            } catch (err) {
                if (err instanceof NotFoundError) return false;
                throw err;
            }
        },
        async resolveHostedSpace(originAppId, key) {
            await servicesFor(env).spaceService.getSpace(originAppId, key);
            const { authority, ...rest } = key;
            return authority !== undefined && authority !== getAppDid(originAppId) ? { ...rest, authority } : rest;
        },
    };
}

/**
 * Layer 2 (internal call-and-response AppView & legacy hosted/custodial) XRPC routes.
 * Preserves every existing Vox Pop and Bardcast endpoint verbatim.
 */
export function registerAppViewRoutes(app: Hono): void {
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
    app.get(
        `/${XRPC_NSID.GetPosts}`,
        rateLimit(RATE_LIMITS.readAggregate),
        requireServiceToken(),
        rateLimit(RATE_LIMITS.read, { keyBy: actingActorKey }),
        async (c) => {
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
                    ...(nextCursor ? { cursor: nextCursor } : {}),
                });
            }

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
        rateLimit(RATE_LIMITS.read),
        requireServiceToken(),
        async (c) => c.json(await servicesFor(c.env as Record<string, unknown> | undefined).tenantStatsService.getStats(getOriginAppId(c))),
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
}
