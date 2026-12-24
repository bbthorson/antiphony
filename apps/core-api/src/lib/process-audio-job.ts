import { z } from 'zod';
import { AudioProcessingService, PROCESSING_LEASE_MS } from '@antiphony/core/services/audio-processing';
import { servicesFor } from '../composition.js';
import { resolveProviders } from './audio-processing.js';
import { logger } from './logger.js';

/**
 * Run one processing job, and classify the result for whatever delivered it.
 *
 * ## Why this is shared rather than inlined in each consumer
 *
 * There are two consume sides and there will keep being two. Cloudflare Queues
 * invokes `queue(batch, env)` and is the production path; `POST /api/v1/system/
 * process-audio` stays as the manual re-drive, which costs nothing and is the
 * thing you want at 3am. Both are thin wrappers around the same
 * `AudioProcessingService.process(originAppId, postId)` call, and both have to
 * make the same judgement about redelivery from the same outcome.
 *
 * They express that judgement in different vocabularies — an HTTP status code
 * versus `ack()`/`retry()` — which is exactly the kind of difference that lets
 * two copies of one decision drift apart silently. So the decision is made
 * once, here, and each consumer only translates it.
 *
 * ## The classification, and why it is worth this much care
 *
 * Retry semantics here are not a description of what happened — they are an
 * instruction about whether to do the work again. Getting it backwards is
 * expensive in a specific way: denoise and transcribe both BILL on the attempt,
 * not on the success, so a wrongly-retried job costs real money every time.
 *
 * The split follows one question — *is there anything a retry could change?*
 *
 *   - **`ran`** — the pass executed. Includes stages that settled `failed`: a
 *     failed stage is already recorded in the post's own state and `process()`
 *     acts only on `pending`, so a redelivery would re-read that state and do
 *     nothing. The retry cannot help and the attempt already cost money.
 *   - **`ran: false`** — the lease was not acquired. `pending` says why it
 *     matters: true means work remains and another runner holds the post, so a
 *     queue hands the job back with a delay (`declinedRetryDelaySeconds`) in
 *     case that runner died; false means the post is gone or already settled,
 *     so the job is done.
 *   - **`invalid`** — a malformed payload is not transient. Retrying replays
 *     the same bad bytes on the same schedule until the queue gives up.
 *   - **`threw`** — the only case to retry AT ONCE. An error escaping `process()` came
 *     from outside a stage's own try/catch — database unreachable, storage down
 *     — which means infrastructure, not this post. Nothing was recorded, so a
 *     retry is both safe and the only thing that recovers it. The lease was
 *     already released in `process()`'s `finally`, so the redelivery can claim
 *     it immediately rather than waiting out the TTL.
 */

const ProcessAudioJobSchema = z.union([
    z.object({ originAppId: z.string().min(1), postId: z.string().min(1) }),
    // A remote post, by URI (specs/audio-service-mode.md §6).
    z.object({ originAppId: z.string().min(1), remoteUri: z.string().min(1).max(512) }),
]);

export type ProcessingJobOutcome =
    | { outcome: 'ran'; ran: true }
    | { outcome: 'ran'; ran: false; pending: boolean }
    | { outcome: 'invalid' }
    | { outcome: 'threw'; err: unknown };

/**
 * Seconds to wait before each redelivery of a declined job, by delivery attempt.
 *
 * A runner that died keeps its lease until it lapses, so the last wait has to
 * outlast a whole lease: whatever the earlier attempts were spent on, the final one
 * then finds a dead runner's lease expired. Short waits come first, for the ordinary
 * case of a live runner that is about to finish.
 *
 * One entry per retry, so the length must equal `max_retries` in wrangler.jsonc.
 */
export const DECLINED_RETRY_DELAYS_SECONDS = [60, 5 * 60, PROCESSING_LEASE_MS / 1000 + 60] as const;

/** @param attempts how many times this message has been delivered, from 1. */
export function declinedRetryDelaySeconds(attempts: number): number {
    const last = DECLINED_RETRY_DELAYS_SECONDS.length - 1;
    return DECLINED_RETRY_DELAYS_SECONDS[Math.min(Math.max(attempts - 1, 0), last)]!;
}

/**
 * Whether the delivering system should hand this job back at once.
 * See § The classification for why only one outcome qualifies.
 *
 * A type predicate rather than a plain boolean so each consumer's non-retry
 * branch narrows to the outcomes it actually has to render — the route reads
 * `result.ran` there, and it should not need a cast to do so.
 */
export function shouldRetry(
    result: ProcessingJobOutcome,
): result is Extract<ProcessingJobOutcome, { outcome: 'threw' }> {
    return result.outcome === 'threw';
}

/**
 * @param raw     — the job payload, already decoded from its transport.
 * @param env     — the runtime bindings, for the composition root. A Worker's
 *                  `env`; `undefined` under Node.
 * @param context — extra log fields identifying the delivery (a request id, a
 *                  queue message id). Purely for correlation.
 */
export async function runProcessingJob(
    raw: unknown,
    env: Record<string, unknown> | undefined,
    context: Record<string, unknown> = {},
): Promise<ProcessingJobOutcome> {
    const parsed = ProcessAudioJobSchema.safeParse(raw);
    if (!parsed.success) {
        logger.error(
            { ...context, issues: parsed.error.issues },
            '[audio-processing] worker: invalid job payload',
        );
        return { outcome: 'invalid' };
    }

    const job = parsed.data;
    const { originAppId } = job;
    // The log context names the post the way the job does: `postId` for a
    // hosted post, `remoteUri` for a remote one (specs/audio-service-mode.md §6).
    const subject = 'remoteUri' in job ? { remoteUri: job.remoteUri } : { postId: job.postId };
    const key = 'remoteUri' in job ? job.remoteUri : job.postId;

    const services = servicesFor(env);
    const service = new AudioProcessingService(
        'remoteUri' in job ? services.remoteProcessingDeps : services.audioProcessingDeps,
        resolveProviders(originAppId),
        logger,
        services.notifier,
    );

    try {
        const ran = await service.process(originAppId, key);
        if (ran) return { outcome: 'ran', ran };
        return { outcome: 'ran', ran, pending: await service.hasPendingWork(originAppId, key) };
    } catch (err) {
        logger.error(
            { ...context, err, ...subject, originAppId },
            '[audio-processing] worker: pass threw; asking for redelivery',
        );
        return { outcome: 'threw', err };
    }
}
