import type {
    AssessmentEnrichmentRecord,
    AudioPostRecord,
    TranscriptEnrichmentRecord,
} from 'shared/types/audio';
import type { ProcessingState } from 'shared/types/processing';
import type { ScopedSpaceKey, SpaceKey, SpaceRecord } from 'shared/types/spaces';

/**
 * AudioPostDependencies is the portable interface the `AudioPostService`
 * (Antiphony `dev.antiphony.audio.post` model) uses to reach the data store
 * and the audio blob store. Lives in `packages/core/` alongside the service;
 * the Postgres binding lives in
 * `apps/core-api/src/adapters/outbound/postgres/audio-posts-dependencies.ts`.
 *
 * **Tenancy:** every read takes `originAppId` — the multi-tenant isolation
 * key. The binding scopes all queries by it so one origin app can never read
 * another's posts.
 */

export interface AudioPostQueryOptions {
    /** Restrict to one kind (denormalized index field). */
    kind?: 'prompt' | 'reply';
    /** Omit posts placed in a space of this NSID type. Flat posts and other space types are kept. */
    excludeSpaceType?: string;
    /** Page size. Default 20. */
    limit?: number;
    /** Cursor — post id to start after (exclusive). */
    cursorId?: string;
}

export interface AudioPostThreadOptions {
    /** Page size. Default 50. */
    limit?: number;
    /** Cursor — post id to start after (exclusive). */
    cursorId?: string;
}

/** Minimal view of a registered remote post, for `resolveReplyBranch` when a hosted reply targets a remote prompt. */
export interface RemoteParentPost {
    uri: string;
    cid: string;
    /** The DID whose repo holds the record. */
    repoDid: string;
    kind: 'prompt' | 'reply';
    /** True when the remote post lives in a space (`space !== null`). */
    inSpace: boolean;
}

export interface AudioPostDependencies {
    /**
     * Generate a new unique post id without creating the document. The id is the
     * `rkey` in the post's `at://{appDid}/{collection}/{rkey}` uri, so the binding
     * mints an AT-Proto record key (a time-sortable TID) — needing a clock +
     * randomness is exactly why id generation lives here on the port, not in core.
     */
    newPostId(): string;

    /**
     * Resolve a tenant (`originAppId`) to the **app DID** that is the `at://`
     * authority for every record it writes (`at://{appDid}/{collection}/{rkey}`).
     * Fail-closed: throws for an unpinned or unvalidated tenant, since a post
     * uri cannot be well-formed without a proven DID authority. Backed by the
     * boot-validated pin snapshot in the adapter — core never reads config.
     */
    getAppDid(originAppId: string): string;

    /**
     * Persist a canonical post record (upsert within its tenant). Rejects,
     * rather than resolving, when the record could not be written — e.g. its id
     * is already taken by another tenant's post — so a caller never reports a
     * post as created that is not stored.
     */
    savePost(record: AudioPostRecord): Promise<void>;

    /**
     * Atomically patch a post's processing state without rewriting the whole record.
     * Prevents clobbering concurrent background worker updates.
     */
    patchProcessingState?(
        originAppId: string,
        postId: string,
        patch: Partial<Omit<ProcessingState, 'updatedAt'>>,
    ): Promise<void>;

    /**
     * Fetch a single post by id, scoped to `originAppId`. Returns null when the
     * post is missing OR belongs to a different origin app (tenancy isolation).
     */
    getPostById(originAppId: string, id: string): Promise<AudioPostRecord | null>;

    /**
     * Look up a registered remote post by URI, scoped to `originAppId`, for
     * hosted replies whose parent lives in `remote_posts`. Returns null when
     * absent or registered only by another tenant.
     */
    getRemoteParentByUri?(originAppId: string, uri: string): Promise<RemoteParentPost | null>;

    /**
     * Fetch several posts by id, scoped to `originAppId`, in one read. Answers
     * the ones that exist in this tenant, in no particular order; an id that is
     * missing or belongs to another origin app is simply absent. A failed read
     * throws: an absent post must mean "not there", never "not loaded".
     */
    getPostsByIds(originAppId: string, ids: string[]): Promise<AudioPostRecord[]>;

    /** List an author's posts within an origin app, newest first, cursor-paginated. */
    queryByAuthor(
        originAppId: string,
        authorId: string,
        options?: AudioPostQueryOptions,
    ): Promise<AudioPostRecord[]>;

    /**
     * List replies whose thread ROOT was authored by `rootAuthorId`, within an
     * origin app, newest first, cursor-paginated. `rootAuthorId` is stamped only
     * on replies, so this query is inherently reply-only (no `kind` filter). The
     * "replies to author X" primitive; a caller BFF composes it into an inbox.
     */
    queryByRootAuthor(
        originAppId: string,
        rootAuthorId: string,
        options?: AudioPostQueryOptions,
    ): Promise<AudioPostRecord[]>;

    /**
     * List replies whose `reply.parent.uri` matches `parentUri`, within an
     * origin app, oldest first (thread reading order), cursor-paginated.
     */
    queryReplies(
        originAppId: string,
        parentUri: string,
        options?: AudioPostThreadOptions,
    ): Promise<AudioPostRecord[]>;

    /**
     * Fetch a flat (public, non-space) post by id across tenancies, for
     * unauthenticated or ATProto inter-service XRPC reads (specs/xrpc-surface.md
     * D-2). MUST return null for any post placed in a space.
     */
    getPublicPostById(id: string): Promise<AudioPostRecord | null>;

    /**
     * List flat (public, non-space) direct replies to `parentUri`, oldest first,
     * cursor-paginated. Never returns replies placed in a private space.
     */
    queryPublicReplies(
        originAppId: string,
        parentUri: string,
        options?: AudioPostThreadOptions,
    ): Promise<AudioPostRecord[]>;

    /**
     * Batch-fetch transcript enrichment records by their subject post uris,
     * each within its own tenant (a transcript is keyed by tenant and subject,
     * migration 0006). Returned Map is keyed by `subject.uri`, which is unique
     * within one batch: hosted URIs differ by authority across tenants, and a
     * remote-post batch is one tenant's. Posts without a transcript are simply
     * absent. The platform-enrichment lift (transcript → embed view) reads from
     * here — never from the canonical record.
     */
    getTranscriptsBySubjectUris(
        subjects: { originAppId: string; uri: string }[],
    ): Promise<Map<string, TranscriptEnrichmentRecord>>;

    /**
     * Batch-fetch assessment enrichment records by their subject post uris,
     * each within its own tenant. Returned Map is keyed by `subject.uri`.
     * Lifted into `AudioEmbedView.assessment` when `processing.assess === 'ready'`.
     */
    getAssessmentsBySubjectUris?(
        subjects: { originAppId: string; uri: string }[],
    ): Promise<Map<string, AssessmentEnrichmentRecord>>;

    /**
     * Resolve a stored audio blob CID (`BlobRef.ref.$link`) to a playable URL,
     * scoped to the owning origin app (the blob lives at a tenancy-scoped path
     * derived from the CID). Returns null when no playable URL can be produced.
     *
     * **Was `signAudioUrl`.** It returned a short-lived signed URL straight to
     * the storage bucket; it now returns a stable URL pointing at the
     * deployment's own audio proxy, which streams the bytes. The rename is not
     * cosmetic — nothing signs anything here any more, and a method still
     * called `sign*` would have kept implying an expiry that callers might
     * reasonably cache around.
     *
     * **`space`** is the post's space, when it has one. Audio in a space is
     * served only with a short-lived signed URL (specs/spaces.md, Phase 2), so
     * with `space` set this returns a signed URL, or null when the deployment
     * can't sign (no playback secret): fail closed, never an unsigned link to
     * private audio.
     */
    resolveAudioUrl(originAppId: string, blobCid: string, space?: SpaceKey): Promise<string | null>;

    /** The tenant's space under `key.authority` (absent: the app DID), or null if it has none by that key. */
    getSpace(originAppId: string, key: ScopedSpaceKey): Promise<SpaceRecord | null>;

    /**
     * Refuse unless the tenant may write under `did`, a DID other than its app
     * DID: it must be registered to this tenant (`tenant_dids`), and its document
     * must still name this deployment as its space host, re-proven on the write
     * path the way the app DID is. Throws a `ServiceError`: 400
     * `AUTHORITY_NOT_REGISTERED`, or 503 `AUTHORITY_CUSTODY_UNPROVEN`.
     */
    assertWritableAuthority(originAppId: string, did: string): Promise<void>;

    /**
     * Where a stored blob lives: `{ space: null }` for public audio, `{ space }`
     * for audio uploaded into a space, `null` when no such blob is stored. Read
     * from the blob's own storage metadata, set when its bytes were first
     * uploaded (the first upload wins; re-uploading identical bytes never moves
     * them). The space's `authority` is absent for the app DID.
     */
    getBlobSpace(originAppId: string, blobCid: string): Promise<{ space: ScopedSpaceKey | null } | null>;

    /**
     * Compute the content CID for a canonical lexicon record — DAG-CBOR
     * encoding, CIDv1, sha2-256 (the AT Protocol record-CID rule). Lives on
     * the dependency port so `@antiphony/core` stays free of codec/runtime
     * deps; the binding implements it with `multiformats` + `@ipld/dag-cbor`.
     */
    cidForRecord(canonicalRecord: Record<string, unknown>): Promise<string>;

    /** Current server time as a `Date`. */
    now(): Date;
}
