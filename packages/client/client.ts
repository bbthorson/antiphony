import { XRPC_NSID } from '@phonicfactory/antiphony-shared/nsid';
import type { AudioPostView, PostListView, PostsView } from '@phonicfactory/antiphony-shared/types/audio';
import type {
    DeletePostRequest,
    DeletePostResult,
    DeleteSpaceResult,
    EraseAuthorResult,
} from '@phonicfactory/antiphony-shared/types/deletion';
import type { ScopedSpaceKey, SpaceView } from '@phonicfactory/antiphony-shared/types/spaces';
import type { RemotePostView, RemoteThreadPage } from '@phonicfactory/antiphony-shared/types/remote-posts';
import type { TenantStats } from '@phonicfactory/antiphony-shared/types/stats';
import type { TenantDidView } from '@phonicfactory/antiphony-shared/types/dids';
import type {
    CreateAudioPostRequest,
    DeleteSpaceXrpcRequest,
    EraseAuthorXrpcRequest,
    PatchAudioPostRequest,
    PutSpaceXrpcRequest,
    RegisterDidXrpcRequest,
    TenantDidListView,
    UnregisterDidXrpcRequest,
} from '@phonicfactory/antiphony-shared/api-codecs';
import {
    AntiphonyClientError,
    createAudioClient,
    type AntiphonyAudioClient,
    type AntiphonyClientConfig,
    type CallOptions,
    type GetAudioParams,
    type ListRemotePostsParams,
    type UploadAudioInput,
} from './audio';
import { createTransport } from './transport';

export {
    AntiphonyClientError,
    type AntiphonyAudioClient,
    type AntiphonyClientConfig,
    type CallOptions,
    type GetAudioParams,
    type ListRemotePostsParams,
    type UploadAudioInput,
};

/**
 * Full typed, framework-free XRPC client for Antiphony.
 *
 * Extends the Layer 1 flat audio-atom client (`AntiphonyAudioClient`, also
 * exported from `@phonicfactory/antiphony-client/audio`) with the Layer 2 call-and-response
 * AppView and legacy hosted-post, Space, custodial-DID, and tenant-stats methods.
 */

export interface GetThreadByIdParams {
    id: string;
    parentUri?: never;
    limit?: number;
    cursor?: string;
}

export interface GetThreadByParentUriParams {
    parentUri: string;
    id?: never;
    limit?: number;
    cursor?: string;
}

export type GetThreadParams = GetThreadByIdParams | GetThreadByParentUriParams;

export interface ThreadPage {
    parent: AudioPostView;
    replies: AudioPostView[];
    cursor: string | null;
}

export interface ParentUriThreadPage {
    parent?: AudioPostView;
    remoteParent?: RemotePostView;
    replies: AudioPostView[];
    cursor?: string | null;
}

export interface ListPostsParams {
    limit?: number;
    cursor?: string;
    kind?: 'prompt' | 'reply';
    rootAuthor?: string;
    excludeSpaceType?: string;
}

export interface CreatePostResult {
    uri: string;
    cid: string;
}

export interface ReprocessPostInput extends PatchAudioPostRequest {
    id: string;
}

export interface GetRemoteThreadParams {
    root: string;
    space?: string;
    limit?: number;
    cursor?: string;
}

export interface ListDidsParams {
    limit?: number;
    cursor?: string;
}

export interface AntiphonyClient extends AntiphonyAudioClient {
    // Hosted audio queries (Layer 2)
    getPost(id: string, opts?: CallOptions): Promise<AudioPostView>;
    /**
     * Several of this tenant's posts by id (rkey), at most `MAX_POSTS_BATCH`,
     * in request order. Missing, deleted and other tenants' posts are left out.
     */
    getPosts(ids: string[], opts?: CallOptions): Promise<PostsView>;
    getThread(params: GetThreadByIdParams, opts?: CallOptions): Promise<ThreadPage>;
    getThread(params: GetThreadByParentUriParams, opts?: CallOptions): Promise<ParentUriThreadPage>;
    getThread(params: GetThreadParams, opts?: CallOptions): Promise<ThreadPage | ParentUriThreadPage>;
    listPosts(params?: ListPostsParams, opts?: CallOptions): Promise<PostListView>;

    // Hosted audio procedures (Layer 2)
    createPost(input: CreateAudioPostRequest, opts?: CallOptions): Promise<CreatePostResult>;
    reprocessPost(input: ReprocessPostInput, opts?: CallOptions): Promise<AudioPostView>;
    deletePost(input: DeletePostRequest, opts?: CallOptions): Promise<DeletePostResult>;
    eraseAuthor(input: EraseAuthorXrpcRequest, opts?: CallOptions): Promise<EraseAuthorResult>;

    // Remote thread query (Layer 2)
    getRemoteThread(params: GetRemoteThreadParams, opts?: CallOptions): Promise<RemoteThreadPage>;

    // Spaces (Layer 2)
    getSpace(params: ScopedSpaceKey, opts?: CallOptions): Promise<SpaceView>;
    putSpace(input: PutSpaceXrpcRequest, opts?: CallOptions): Promise<SpaceView>;
    deleteSpace(input: DeleteSpaceXrpcRequest, opts?: CallOptions): Promise<DeleteSpaceResult>;

    // Custodial multi-DID tenancy & stats (Layer 2)
    registerDid(input: RegisterDidXrpcRequest, opts?: CallOptions): Promise<TenantDidView>;
    getDid(did: string, opts?: CallOptions): Promise<TenantDidView>;
    listDids(params?: ListDidsParams, opts?: CallOptions): Promise<TenantDidListView>;
    unregisterDid(input: UnregisterDidXrpcRequest, opts?: CallOptions): Promise<{ deleted: boolean }>;
    getStats(opts?: CallOptions): Promise<TenantStats>;
}

export function createAntiphonyClient(config: AntiphonyClientConfig): AntiphonyClient {
    const audio = createAudioClient(config);
    const { query, procedure } = createTransport(config);

    function getThread(params: GetThreadByIdParams, opts?: CallOptions): Promise<ThreadPage>;
    function getThread(params: GetThreadByParentUriParams, opts?: CallOptions): Promise<ParentUriThreadPage>;
    function getThread(params: GetThreadParams, opts?: CallOptions): Promise<ThreadPage | ParentUriThreadPage>;
    function getThread(params: GetThreadParams, opts?: CallOptions): Promise<ThreadPage | ParentUriThreadPage> {
        return query(
            XRPC_NSID.GetThread,
            {
                id: params.id,
                parentUri: params.parentUri,
                limit: params.limit,
                cursor: params.cursor,
            },
            opts,
        );
    }

    return {
        ...audio,

        getPost: (id, opts) => query(XRPC_NSID.GetPost, { id }, opts),
        getPosts: (ids, opts) => query(XRPC_NSID.GetPosts, { ids }, opts),
        getThread,
        listPosts: (params, opts) =>
            query(
                XRPC_NSID.ListPosts,
                {
                    limit: params?.limit,
                    cursor: params?.cursor,
                    kind: params?.kind,
                    rootAuthor: params?.rootAuthor,
                    excludeSpaceType: params?.excludeSpaceType,
                },
                opts,
            ),

        createPost: (input, opts) => procedure(XRPC_NSID.CreatePost, input, opts),
        reprocessPost: (input, opts) => procedure(XRPC_NSID.ReprocessPost, input, opts),
        deletePost: (input, opts) => procedure(XRPC_NSID.DeletePost, input, opts),
        eraseAuthor: (input, opts) => procedure(XRPC_NSID.EraseAuthor, input, opts),

        getRemoteThread: (params, opts) =>
            query(
                XRPC_NSID.GetRemoteThread,
                { root: params.root, space: params.space, limit: params.limit, cursor: params.cursor },
                opts,
            ),

        getSpace: (params, opts) =>
            query(XRPC_NSID.GetSpace, { type: params.type, skey: params.skey, authority: params.authority }, opts),
        putSpace: (input, opts) => procedure(XRPC_NSID.PutSpace, input, opts),
        deleteSpace: (input, opts) => procedure(XRPC_NSID.DeleteSpace, input, opts),

        registerDid: (input, opts) => procedure(XRPC_NSID.RegisterDid, input, opts),
        getDid: (did, opts) => query(XRPC_NSID.GetDid, { did }, opts),
        listDids: (params, opts) =>
            query(XRPC_NSID.ListDids, { limit: params?.limit, cursor: params?.cursor }, opts),
        unregisterDid: (input, opts) => procedure(XRPC_NSID.UnregisterDid, input, opts),
        getStats: (opts) => query(XRPC_NSID.GetStats, undefined, opts),
    };
}
