import { NotFoundError, ServiceError } from 'shared/errors';
import {
    PROCESSING_STAGES,
    toProcessingView,
    type ProcessingStageMap,
    type ProcessingView,
} from 'shared/types/processing';
import type {
    ProcessingHealth,
    ProcessingIssue,
    ProcessingStageErrorView,
} from 'shared/types/processing-health';
import type {
    ProcessingHealthDependencies,
    ProcessingIssueRow,
    ProcessingIssueRows,
} from '../ports/processing-health-dependencies';
import { PROCESSING_LEASE_MS } from './audio-processing';

/** 400: a redrive named a post that never requested any processing. */
export const NO_PROCESSING_REQUESTED = 'NO_PROCESSING_REQUESTED';

/** The window the stage counts and the failure list cover. */
const PROCESSING_HEALTH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a pending post must sit unchanged before it counts as stuck.
 *
 * Above the lease (20 minutes) on purpose. A post whose runner died holding the
 * lease is unclaimable until the lease lapses, so anything shorter would report
 * as stuck a post no redelivery could have claimed yet. The queue's last retry
 * can still be on its way a little past this (core-api's
 * `declinedRetryDelaySeconds`); a redrive then only duplicates it, and the lease
 * makes duplicates harmless.
 */
export const STUCK_AFTER_MS = PROCESSING_LEASE_MS + 10 * 60 * 1000;

/** How many posts each list names. The count is always the full count. */
const PROCESSING_ISSUE_LIMIT = 50;

export interface RedriveOutcome {
    /** Whether the caller should dispatch a processing job: a stage is pending. */
    dispatch: boolean;
    stages: ProcessingView;
}

/**
 * The operator's view of the audio processing pipeline
 * (specs/processing-health.md): is it moving, what failed and why, and what is
 * stuck — plus the one action that read makes necessary, putting a post back
 * on the queue.
 *
 * Read-only apart from `redrive`, which never requests a stage the post did
 * not already request. It performs no dispatch itself: queueing is a transport
 * concern, owned by the core-api adapter exactly as for `reprocessPost`.
 */
export class ProcessingHealthService {
    constructor(private readonly deps: ProcessingHealthDependencies) {}

    async getHealth(originAppId: string): Promise<ProcessingHealth> {
        const asOf = this.deps.now();
        const windowStart = new Date(asOf.getTime() - PROCESSING_HEALTH_WINDOW_MS);
        const unchangedBefore = new Date(asOf.getTime() - STUCK_AFTER_MS);

        const [stages, stuck, failed] = await Promise.all([
            this.deps.countStageStatuses(originAppId, windowStart),
            this.deps.listStuck(originAppId, { unchangedBefore, now: asOf, limit: PROCESSING_ISSUE_LIMIT }),
            this.deps.listFailed(originAppId, { since: windowStart, limit: PROCESSING_ISSUE_LIMIT }),
        ]);

        return {
            asOf: asOf.toISOString(),
            windowStart: windowStart.toISOString(),
            stages,
            stuck: toIssueList(stuck),
            failed: toIssueList(failed),
            stuckAfterMinutes: STUCK_AFTER_MS / 60_000,
        };
    }

    /**
     * Put one post's processing back on the queue, as its operator.
     *
     * Pending stages are left as they are: the worker acts on `pending`, so
     * dispatching is the whole fix for a post whose job was lost. With
     * `retryFailed`, failed stages return to `pending` first — opt-in, because
     * re-running a billable stage spends again. Stages that were never
     * requested stay unrequested, and `skipped` stays `skipped`: a deployment
     * with no provider will not have grown one.
     */
    async redrive(
        originAppId: string,
        postId: string,
        opts: { retryFailed?: boolean } = {},
    ): Promise<RedriveOutcome> {
        const post = await this.deps.getPostById(originAppId, postId);
        if (!post) throw new NotFoundError(`Post not found: ${postId}`);
        if (!post.processing) {
            throw new ServiceError('The post never requested processing', 400, undefined, NO_PROCESSING_REQUESTED);
        }

        const patch: ProcessingStageMap = {};
        if (opts.retryFailed) {
            for (const stage of PROCESSING_STAGES) {
                if (post.processing[stage] === 'failed') patch[stage] = 'pending';
            }
        }
        if (Object.keys(patch).length > 0) {
            await this.deps.patchProcessingState(originAppId, postId, patch);
        }

        const stages = toProcessingView({ ...post.processing, ...patch });
        const dispatch = PROCESSING_STAGES.some((stage) => stages[stage] === 'pending');
        return { dispatch, stages };
    }
}

function toIssueList(rows: ProcessingIssueRows): { count: number; items: ProcessingIssue[] } {
    return { count: rows.count, items: rows.items.map(toIssue) };
}

function toIssue(row: ProcessingIssueRow): ProcessingIssue {
    const errors: ProcessingStageErrorView[] = [];
    for (const stage of PROCESSING_STAGES) {
        const recorded = row.processing.errors?.[stage];
        // Only for a stage that is failed NOW. A reason is cleared on `ready`
        // but not on `pending`, so a stage being retried still carries its old
        // one; reporting it beside a pending status would read as a new failure.
        if (recorded && row.processing[stage] === 'failed') {
            errors.push({ stage, message: recorded.message, at: recorded.at.toISOString() });
        }
    }
    return {
        id: row.id,
        kind: row.kind,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.processing.updatedAt.toISOString(),
        stages: toProcessingView(row.processing),
        errors,
        ...(row.leaseUntil ? { leaseUntil: row.leaseUntil.toISOString() } : {}),
    };
}
