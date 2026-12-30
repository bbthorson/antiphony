import { XRPC_NSID } from '@phonicfactory/antiphony-shared/nsid';
import type {
    DeleteRemotePostResult,
    RecheckRemoteSpaceRequest,
    RecheckRemoteSpaceResult,
    RegisterRemotePostRequest,
    RemotePostListView,
    RemotePostsView,
    RemotePostView,
    ReprocessRemotePostRequest,
    UnregisterRemotePostRequest,
} from '@phonicfactory/antiphony-shared/types/remote-posts';
import type {
    ProcessingHealth,
    RedriveProcessingRequest,
    RedriveProcessingResult,
} from '@phonicfactory/antiphony-shared/types/processing-health';
import type { RegisterTenantRequest, TenantView } from '@phonicfactory/antiphony-shared/types/tenants';
import type { DescribeServerResult, UploadAudioResult } from '@phonicfactory/antiphony-shared/api-codecs';
import {
    AntiphonyClientError,
    buildUrl,
    createTransport,
    type AntiphonyClientConfig,
    type CallOptions,
} from './transport';

export { AntiphonyClientError, type AntiphonyClientConfig, type CallOptions };

export interface UploadAudioInput {
    bytes: Uint8Array | ArrayBuffer;
    contentType: string;
    spaceType?: string;
    skey?: string;
    spaceAuthority?: string;
    remoteSpace?: string;
}

export interface GetAudioParams {
    cid: string;
    /** A derived rendition instead of the stored bytes. */
    format?: 'mp3';
    /** A single `bytes=start-end` range, sent as the `Range` header. */
    range?: string;
}

export interface ListRemotePostsParams {
    repo?: string;
    space?: string;
    kind?: 'prompt' | 'reply';
    limit?: number;
    cursor?: string;
}

/**
 * Layer 1 (flat, unopinionated audio-atom) client for Antiphony.
 *
 * Exposes PDS-first audio registration, enrichment, playback, upload, and
 * tenant health methods without any hosted-post, threading (`getThread`,
 * `getRemoteThread`), Space-creation, or custodial-DID methods.
 */
export interface AntiphonyAudioClient {
    // Flat audio registration & reads
    registerPost(input: RegisterRemotePostRequest, opts?: CallOptions): Promise<RemotePostView>;
    getRemotePost(uri: string, opts?: CallOptions): Promise<RemotePostView>;
    getRemotePosts(uris: string[], opts?: CallOptions): Promise<RemotePostsView>;
    listRemotePosts(params?: ListRemotePostsParams, opts?: CallOptions): Promise<RemotePostListView>;
    reprocessRemotePost(input: ReprocessRemotePostRequest, opts?: CallOptions): Promise<RemotePostView>;
    unregisterPost(input: UnregisterRemotePostRequest, opts?: CallOptions): Promise<DeleteRemotePostResult>;
    recheckRemoteSpace(input: RecheckRemoteSpaceRequest, opts?: CallOptions): Promise<RecheckRemoteSpaceResult>;

    // Audio upload & playback
    uploadAudio(input: UploadAudioInput, opts?: CallOptions): Promise<UploadAudioResult>;
    getPlaybackUrl(cid: string, opts?: CallOptions): Promise<{ url: string }>;
    /**
     * The bytes of a blob this tenant stored, in a space or not, with its own
     * service auth. Resolves to the streaming `Response` (200, or 206 for a
     * range) and throws `AntiphonyClientError` otherwise. For server reads;
     * give browsers a `getPlaybackUrl` URL instead.
     */
    getAudio(params: GetAudioParams, opts?: CallOptions): Promise<Response>;

    // Tenant registration & processing health
    describeServer(opts?: CallOptions): Promise<DescribeServerResult>;
    registerTenant(input?: RegisterTenantRequest, opts?: CallOptions): Promise<TenantView>;
    getTenantRegistration(opts?: CallOptions): Promise<TenantView>;
    getProcessingHealth(opts?: CallOptions): Promise<ProcessingHealth>;
    redriveProcessing(input: RedriveProcessingRequest, opts?: CallOptions): Promise<RedriveProcessingResult>;
}

/**
 * Create a Layer 1 flat audio-atom XRPC client (usable without touching any
 * thread, hosted-post, Space, or custodial-DID methods).
 */
export function createAudioClient(config: AntiphonyClientConfig): AntiphonyAudioClient {
    const { fetchImpl, headersFor, parseResponse, query, procedure } = createTransport(config);

    return {
        registerPost: (input, opts) => procedure(XRPC_NSID.RegisterPost, input, opts),
        getRemotePost: (uri, opts) => query(XRPC_NSID.GetRemotePost, { uri }, opts),
        getRemotePosts: (uris, opts) => query(XRPC_NSID.GetRemotePosts, { uris }, opts),
        listRemotePosts: (params, opts) =>
            query(
                XRPC_NSID.ListRemotePosts,
                {
                    repo: params?.repo,
                    space: params?.space,
                    kind: params?.kind,
                    limit: params?.limit,
                    cursor: params?.cursor,
                },
                opts,
            ),
        reprocessRemotePost: (input, opts) => procedure(XRPC_NSID.ReprocessRemotePost, input, opts),
        unregisterPost: (input, opts) => procedure(XRPC_NSID.UnregisterPost, input, opts),
        recheckRemoteSpace: (input, opts) => procedure(XRPC_NSID.RecheckRemoteSpace, input, opts),

        uploadAudio: async (input, opts) => {
            const url = buildUrl(config.baseUrl, XRPC_NSID.UploadAudio, {
                spaceType: input.spaceType,
                skey: input.skey,
                spaceAuthority: input.spaceAuthority,
                remoteSpace: input.remoteSpace,
            });
            const body =
                input.bytes instanceof ArrayBuffer
                    ? input.bytes
                    : input.bytes.buffer.slice(
                          input.bytes.byteOffset,
                          input.bytes.byteOffset + input.bytes.byteLength,
                      );
            const res = await fetchImpl(url, {
                method: 'POST',
                headers: await headersFor(XRPC_NSID.UploadAudio, opts, { 'content-type': input.contentType }),
                body: body as ArrayBuffer,
                signal: opts?.signal,
            });
            return parseResponse<UploadAudioResult>(res);
        },
        getPlaybackUrl: (cid, opts) => query(XRPC_NSID.GetPlaybackUrl, { cid }, opts),
        getAudio: async (params, opts) => {
            const res = await fetchImpl(
                buildUrl(config.baseUrl, XRPC_NSID.GetAudio, { cid: params.cid, format: params.format }),
                {
                    method: 'GET',
                    headers: await headersFor(XRPC_NSID.GetAudio, opts, params.range ? { range: params.range } : {}),
                    signal: opts?.signal,
                },
            );
            if (res.ok) return res;
            return parseResponse<never>(res);
        },

        describeServer: (opts) => query(XRPC_NSID.DescribeServer, undefined, opts),
        registerTenant: (input, opts) => procedure(XRPC_NSID.RegisterTenant, input ?? {}, opts),
        getTenantRegistration: (opts) => query(XRPC_NSID.GetTenantRegistration, undefined, opts),
        getProcessingHealth: (opts) => query(XRPC_NSID.GetProcessingHealth, undefined, opts),
        redriveProcessing: (input, opts) => procedure(XRPC_NSID.RedriveProcessing, input, opts),
    };
}
