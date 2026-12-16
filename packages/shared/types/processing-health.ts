import { z } from 'zod';
import { PostKindSchema } from './audio';
import { PROCESSING_STAGES, ProcessingStageSchema, ProcessingViewSchema, MAX_STAGE_ERROR_LENGTH } from './processing';

/**
 * Processing health — what `dev.antiphony.tenant.getProcessingHealth` answers
 * about the calling tenant's own audio processing (specs/processing-health.md).
 *
 * The question it exists for is the operator's: *is the pipeline working?*
 * Before it, the answer was in logs only. A stage that failed stored the word
 * `failed` and nothing else; a post whose job was lost sat `pending` with
 * nothing to find it by; and the stage counts were not countable from outside
 * without reading every post.
 *
 * Tenant-scoped and viewer-less, like `getStats`. Unlike `getStats` it names
 * posts — by id, never by author — because "something is stuck" is useless
 * without saying which. The tenant already owns every post it names.
 *
 * Hosted posts only. Remote posts process through the same service but are
 * not in this answer yet.
 */

/** How many posts have a stage in each status. Stages not requested are not counted. */
export const StageStatusCountsSchema = z.object({
    pending: z.number().int().min(0),
    ready: z.number().int().min(0),
    failed: z.number().int().min(0),
    skipped: z.number().int().min(0),
});
export type StageStatusCounts = z.infer<typeof StageStatusCountsSchema>;

/** Status counts for every stage. Every stage is present, with zeros when nothing requested it. */
export const ProcessingStageCountsSchema = z.object({
    transcribe: StageStatusCountsSchema,
    denoise: StageStatusCountsSchema,
    trim: StageStatusCountsSchema,
    waveform: StageStatusCountsSchema,
    assess: StageStatusCountsSchema,
});
export type ProcessingStageCounts = z.infer<typeof ProcessingStageCountsSchema>;

/** A stage's recorded failure reason, as an operator reads it. */
export const ProcessingStageErrorViewSchema = z.object({
    stage: ProcessingStageSchema,
    message: z.string().max(MAX_STAGE_ERROR_LENGTH),
    at: z.iso.datetime(),
});
export type ProcessingStageErrorView = z.infer<typeof ProcessingStageErrorViewSchema>;

/** One post that needs an operator's attention: stuck, or with a failed stage. */
export const ProcessingIssueSchema = z.object({
    id: z.string().max(128),
    kind: PostKindSchema,
    createdAt: z.iso.datetime(),
    /** When the post's processing state last changed. */
    updatedAt: z.iso.datetime(),
    stages: ProcessingViewSchema,
    /** Recorded reasons for the stages currently `failed`. Empty for a failure that predates reasons. */
    errors: z.array(ProcessingStageErrorViewSchema).max(PROCESSING_STAGES.length),
    /** Set while a runner holds the post, or after one died holding it. */
    leaseUntil: z.iso.datetime().optional(),
});
export type ProcessingIssue = z.infer<typeof ProcessingIssueSchema>;

/** A count, and the newest of the posts it counts. */
export const ProcessingIssueListSchema = z.object({
    count: z.number().int().min(0),
    items: z.array(ProcessingIssueSchema).max(50),
});
export type ProcessingIssueList = z.infer<typeof ProcessingIssueListSchema>;

export const ProcessingHealthSchema = z.object({
    /** The read time every figure was taken at. */
    asOf: z.iso.datetime(),
    /** Start of the window `stages` and `failed` cover: posts created at or after it. */
    windowStart: z.iso.datetime(),
    /** Per-stage status counts over posts created in the window. */
    stages: ProcessingStageCountsSchema,
    /**
     * Posts with a stage still `pending` whose state has not moved for
     * `stuckAfterMinutes` and that no live runner holds. All time, not windowed:
     * a stuck post does not stop mattering after a week.
     */
    stuck: ProcessingIssueListSchema,
    /** Posts created in the window with at least one stage `failed`, newest change first. */
    failed: ProcessingIssueListSchema,
    /** How long a pending post must sit unchanged to count as stuck. */
    stuckAfterMinutes: z.number().int().min(1),
});
export type ProcessingHealth = z.infer<typeof ProcessingHealthSchema>;

/** Input to `dev.antiphony.tenant.redriveProcessing`. */
export const RedriveProcessingRequestSchema = z.object({
    id: z.string().min(1).max(128),
    /**
     * Also return `failed` stages to `pending` before dispatching. Off by
     * default: re-running a failed billable stage spends again, so it is asked
     * for, never implied.
     */
    retryFailed: z.boolean().optional(),
});
export type RedriveProcessingRequest = z.infer<typeof RedriveProcessingRequestSchema>;

/** Output of `dev.antiphony.tenant.redriveProcessing`. */
export const RedriveProcessingResultSchema = z.object({
    /** Whether a processing job was queued. False when nothing was left pending. */
    dispatched: z.boolean(),
    /** The post's stage statuses after the redrive was applied. */
    stages: ProcessingViewSchema,
});
export type RedriveProcessingResult = z.infer<typeof RedriveProcessingResultSchema>;
