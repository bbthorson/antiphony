import type { AudioPostRecord } from 'shared/types/audio';
import type { ProcessingState } from 'shared/types/processing';
import type { ProcessingStageCounts } from 'shared/types/processing-health';

/**
 * One post as the health read sees it: enough to name it and say what state
 * its processing is in. Never the author — an operator acts on a post, and the
 * read is not a way to enumerate who posted what.
 */
export interface ProcessingIssueRow {
    id: string;
    kind: 'prompt' | 'reply';
    createdAt: Date;
    processing: ProcessingState;
    leaseUntil: Date | null;
}

export interface ProcessingIssueRows {
    /** Every match, not only the rows returned. */
    count: number;
    items: ProcessingIssueRow[];
}

/**
 * Storage port for `ProcessingHealthService` (specs/processing-health.md). The
 * Postgres binding lives in
 * `apps/core-api/src/adapters/outbound/postgres/processing-health-dependencies.ts`.
 *
 * Every method is scoped to one tenant. Hosted posts only.
 */
export interface ProcessingHealthDependencies {
    /** Per-stage status counts over the tenant's posts created at or after `since`. */
    countStageStatuses(originAppId: string, since: Date): Promise<ProcessingStageCounts>;

    /**
     * Posts with any stage `pending` whose processing state last changed before
     * `unchangedBefore`, and whose lease is absent or expired at `now`. Most
     * recently changed first.
     */
    listStuck(
        originAppId: string,
        opts: { unchangedBefore: Date; now: Date; limit: number },
    ): Promise<ProcessingIssueRows>;

    /** Posts created at or after `since` with any stage `failed`. Most recently changed first. */
    listFailed(originAppId: string, opts: { since: Date; limit: number }): Promise<ProcessingIssueRows>;

    /** Load one post, tenant-scoped. Null if gone or another tenant's. */
    getPostById(originAppId: string, postId: string): Promise<AudioPostRecord | null>;

    /** Merge a processing-state patch onto the post; the same write the processing worker uses. */
    patchProcessingState(
        originAppId: string,
        postId: string,
        patch: Partial<Omit<ProcessingState, 'updatedAt'>>,
    ): Promise<void>;

    now(): Date;
}
