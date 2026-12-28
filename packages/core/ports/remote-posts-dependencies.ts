import type { AssessmentEnrichmentRecord, TranscriptEnrichmentRecord } from 'shared/types/audio';
import type { ProcessingState, ResolvedProcessing } from 'shared/types/processing';
import type { RemoteAudioPostRecord, RemoteSpace } from 'shared/types/remote-posts';
import type { ScopedSpaceKey } from 'shared/types/spaces';

/**
 * A registered remote post as stored (`remote_posts`, migrations 0006, 0008). The
 * record lives in another repo; this is Antiphony's index of it, its copy of
 * the blob, and the processing state of that copy.
 */
export interface RemotePostRow {
    originAppId: string;
    uri: string;
    cid: string;
    /** The DID whose repo holds the record: the URI's authority, or a space record's author segment. */
    repoDid: string;
    collection: string;
    rkey: string;
    /** The space the record is in; null for a plain repo record. */
    space: RemoteSpace | null;
    /**
     * `fetched`: read from the source by Antiphony (a repo record, or a space
     * record on a delegation, Phase C). `pushed`: sent by the tenant (Phase B).
     */
    verified: 'fetched' | 'pushed';
    record: RemoteAudioPostRecord;
    blob: { cid: string; mimeType: string; size: number };
    /** The post plays from signed URLs only: always for a space record (see migration 0006). */
    blobPrivate: boolean;
    processing?: ProcessingState;
    createdAt: Date;
    registeredAt: Date;
    checkedAt: Date;
    goneAt: Date | null;
    unreachableSince: Date | null;
}

/** What `saveRemotePost` writes; the bookkeeping columns default. */
export type RemotePostWrite = Omit<RemotePostRow, 'registeredAt' | 'checkedAt' | 'goneAt' | 'unreachableSince'>;

/** One row due for a sweep recheck. */
export interface RemoteSweepRow {
    originAppId: string;
    uri: string;
    cid: string;
    verified: 'fetched' | 'pushed';
    goneAt: Date | null;
    unreachableSince: Date | null;
}

/** A space with rows due for a recheck, and when the oldest was last checked. */
export interface RemoteSpaceDue {
    originAppId: string;
    space: RemoteSpace;
    oldestCheck: Date;
}

/** Which of a tenant's registered posts a listing returns. Every part is optional; they combine. */
export interface RemotePostFilter {
    /** The DID whose repo holds the record. */
    repoDid?: string;
    /** The space the record is in. */
    space?: RemoteSpace;
    kind?: 'prompt' | 'reply';
}

/** A position in the newest-first listing: the last row of the page before. */
export interface RemoteListPosition {
    createdAt: Date;
    uri: string;
}

/** The outcome of one recheck, recorded on the row. */
export type RemoteCheckOutcome = 'present' | 'gone' | 'unreachable';

export interface RemotePostDependencies {
    getRemotePost(originAppId: string, uri: string): Promise<RemotePostRow | null>;

    /**
     * Insert or replace the row for `(originAppId, uri)`. Clears any ledger
     * entry for it (a re-registration of a record that still exists), and
     * resets the sweep's bookkeeping: the record was just read.
     */
    saveRemotePost(row: RemotePostWrite): Promise<void>;

    /** When this tenant's registration of `uri` was removed, if it was. */
    getDeletedRemotePost(originAppId: string, uri: string): Promise<{ deletedAt: Date; reason: 'tenant' | 'gone' } | null>;

    /**
     * Remove a registration in one statement: the row, its transcript, a
     * ledger entry, and its blob and variants queued for the drain (which
     * keeps any another post still references). False if there was none.
     */
    deleteRemotePost(originAppId: string, uri: string, reason: 'tenant' | 'gone'): Promise<boolean>;

    /** Registered replies whose `reply.root` is `rootUri`, oldest first, paged by URI. Optionally restricted to one space. */
    listThread(
        originAppId: string,
        rootUri: string,
        page: { limit: number; cursor?: string; space?: RemoteSpace },
    ): Promise<{ items: RemotePostRow[]; nextCursor: string | null }>;

    /**
     * This tenant's registered posts matching `filter`, newest first by
     * `(createdAt, uri)`, strictly after `page.after` when given. `next` is
     * the position to continue from, or null when this was the last page.
     */
    listRemotePosts(
        originAppId: string,
        filter: RemotePostFilter,
        page: { limit: number; after?: RemoteListPosition },
    ): Promise<{ items: RemotePostRow[]; next: RemoteListPosition | null }>;

    /** This tenant's registered posts among `uris`, in no particular order. */
    getRemotePosts(originAppId: string, uris: string[]): Promise<RemotePostRow[]>;

    /** Merge requested stages onto the stored state (stamps `updatedAt`). */
    mergeProcessing(originAppId: string, uri: string, resolved: ResolvedProcessing): Promise<void>;

    /**
     * The repo records least recently checked, for the deletion sweep. Never a
     * space record: reading one takes a fresh delegation (§8.1).
     */
    listForSweep(limit: number): Promise<RemoteSweepRow[]>;

    /**
     * This tenant's rows in `space` last checked before `checkedBefore`, least
     * recently checked first, pushed and fetched alike.
     */
    listSpaceRows(originAppId: string, space: RemoteSpace, checkedBefore: Date, limit: number): Promise<RemoteSweepRow[]>;

    /**
     * Spaces whose oldest row was last checked before `checkedBefore`, oldest
     * first, among spaces holding at least one row Antiphony read on a
     * delegation (`fetched`).
     */
    listSpacesDue(checkedBefore: Date, limit: number): Promise<RemoteSpaceDue[]>;

    /** A pushed row read back on a credential with the same CID: it is now `fetched`. */
    markFetched(originAppId: string, uri: string): Promise<void>;

    /**
     * Record a recheck. `present` clears `goneAt` and `unreachableSince`;
     * `gone` sets `goneAt` if unset and clears `unreachableSince`;
     * `unreachable` sets `unreachableSince` if unset and clears `goneAt` (two
     * "gone" reads must be consecutive). Always stamps `checkedAt`.
     */
    recordCheck(originAppId: string, uri: string, outcome: RemoteCheckOutcome): Promise<void>;

    getTranscripts(originAppId: string, uris: string[]): Promise<Map<string, TranscriptEnrichmentRecord>>;

    getAssessments?(originAppId: string, uris: string[]): Promise<Map<string, AssessmentEnrichmentRecord>>;

    /**
     * Whether the tenant already stores these bytes, and the space they are
     * marked private for (null ⇒ public). A stored blob is never re-downloaded.
     */
    getStoredBlob(originAppId: string, cid: string): Promise<{ space: ScopedSpaceKey | null } | null>;

    /**
     * Store downloaded bytes under their CID: public, or private for `space`
     * when they came from a space record. If an object with that CID appeared
     * meanwhile it is kept as it is, and its marking returned.
     */
    storeBlob(
        originAppId: string,
        cid: string,
        bytes: Uint8Array,
        mimeType: string,
        space?: RemoteSpace,
    ): Promise<{ space: ScopedSpaceKey | null }>;

    /**
     * Whether a **verified** public record of this tenant references the blob
     * as its audio: a hosted flat post, or a remote post Antiphony fetched
     * from a public repo (§7). Pushed records never count.
     */
    hasVerifiedPublicReference(originAppId: string, blobCid: string): Promise<boolean>;

    /**
     * Turn a private blob public (§7): rewrite the marking off the original
     * and off every derived variant any of the tenant's posts made from it
     * (`processedBlobCid`, `derivedBlobCids`), in one step. Paths and CIDs
     * don't change. Idempotent; never the other way.
     */
    makeBlobPublic(originAppId: string, blobCid: string): Promise<void>;

    /** The CID of raw bytes (CIDv1, raw, sha2-256), as atproto blob refs use. */
    cidForBytes(bytes: Uint8Array): Promise<string>;

    /** The CID of a record in atproto's JSON form (`$link` as a CID link). */
    cidForRepoRecord(value: unknown): Promise<string>;

    /** A playback URL: stable for a public blob, signed for a private one (null if it can't sign). */
    resolveAudioUrl(originAppId: string, blobCid: string, isPrivate: boolean): Promise<string | null>;

    now(): Date;
}
