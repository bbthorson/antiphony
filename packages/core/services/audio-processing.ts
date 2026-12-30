import type { AudioPostRecord, TimedTranscript } from 'shared/types/audio';
import type { ScopedSpaceKey } from 'shared/types/spaces';
import {
    BYTE_MUTATING_STAGES,
    DERIVED_STAGES,
    PROCESSING_STAGES,
    MAX_STAGE_ERROR_LENGTH,
    type ProcessingStage,
    type ProcessingStageErrors,
    type ProcessingStageMap,
    type ProcessingClass,
    type ProcessingState,
} from 'shared/types/processing';
import {
    ASSESS_QUESTION_SETS,
    questionsForPost,
    toPerMilleDistribution,
    type AssessQuestionSet,
} from '../assess/question-sets';
import type { AudioProcessingDependencies, ProcessingSubject } from '../ports/audio-processing-dependencies';
import type { TranscriberPort } from '../ports/transcription';
import type { DenoiserPort } from '../ports/audio-denoiser';
import { NoEligibleProviderError } from '../ports/provider-errors';
import type { TrimmerPort } from '../ports/audio-trimmer';
import type { WaveformPort } from '../ports/audio-waveform';
import type { AssessorPort } from '../ports/assessor';
import { type Logger, defaultLogger } from '../ports/logger';
import { type ProcessingNotifierPort, noopNotifier } from '../ports/processing-notifier';
import { normalizeAtUri } from './space-uri';

export interface ProcessingProviders {
    transcriber?: TranscriberPort;
    denoiser?: DenoiserPort;
    trimmer?: TrimmerPort;
    waveform?: WaveformPort;
    assessor?: AssessorPort;
    /** Question sets to run when `assess` executes. Defaults to `[quality]`. */
    assessSets?: readonly AssessQuestionSet[];
    /**
     * The tenant's transcription vocabulary, from its processing profile:
     * words every post from it may contain. Sent after the post's own hints.
     */
    transcribeVocabulary?: readonly string[];
}

/** Which stages a deployment can actually perform, given its wired providers. */
export type ProcessingCapabilities = Record<ProcessingStage, boolean>;

/**
 * The single mapping from wired providers to runnable stages. Both the
 * deployment's advertised capabilities and this service's recompute filter
 * derive from here — two copies drift, and a copy that says a stage is
 * runnable when the recompute filter says it is not yields a stage that runs
 * on request but is never refreshed when its variant changes.
 *
 * The `Record<ProcessingStage, …>` return type is the guard: adding a stage to
 * `PROCESSING_STAGES` makes this literal a compile error until it is handled.
 */
export function capabilitiesOf(providers: ProcessingProviders): ProcessingCapabilities {
    return {
        transcribe: !!providers.transcriber,
        denoise: !!providers.denoiser,
        trim: !!providers.trimmer,
        waveform: !!providers.waveform,
        assess: !!providers.assessor,
    };
}

/**
 * The longest a runtime will let one processing pass run before killing it.
 *
 * Not a policy this codebase chooses — a fact about each place the pass
 * executes, and the same number in all three:
 *
 *   - **Cloud Run** — `--timeout 900` in `.github/workflows/deploy.yml`, sized
 *     for the worker route's two ffmpeg passes plus a denoise call.
 *   - **Cloud Tasks** — `dispatchDeadline`, set from this constant by the
 *     dispatcher so the delivery cannot outlast the runtime serving it.
 *   - **Cloudflare Queues** — the consumer invocation cap, which is the
 *     platform's own and cannot be raised.
 *
 * Named here, next to the lease, because the ONLY thing that matters about it
 * is its relationship to the lease — see below.
 */
export const PROCESSING_EXECUTION_CEILING_MS = 15 * 60 * 1000;

/**
 * How long a runner's exclusive claim on a post lasts.
 *
 * Bounded from BELOW by the longest plausible pass — denoise is a network call
 * to ElevenLabs over a multi-megabyte upload, followed by two local ffmpeg
 * runs — because a lease that lapses under a live holder permits the very
 * overlap it exists to prevent. Bounded from ABOVE by how long a post stays
 * stuck after a runner dies without releasing, since nothing reclaims it
 * before expiry.
 *
 * ## The invariant: the lease must OUTLAST the execution ceiling
 *
 *     PROCESSING_LEASE_MS  >  PROCESSING_EXECUTION_CEILING_MS
 *
 * A runner permitted to run as long as its own lease is one whose claim can
 * expire while it is still writing, letting a second runner start underneath
 * it — the concurrent-write hazard the lease exists to close, reached from the
 * one direction the lease cannot defend against.
 *
 * This was previously 15 minutes, i.e. *exactly* the ceiling, with no margin at
 * all. That is easy to read as deliberate — the Cloud Tasks adapter derived its
 * `dispatchDeadline` from this constant on the reasoning that a delivery must
 * never outlive its own lease, and equality does satisfy "never longer". But
 * equality is the boundary case where the hazard is live rather than excluded:
 * a pass that runs to the cap has a lease lapsing at the same instant.
 *
 * Cloudflare Queues is what surfaced it — its consumer cap is 15 minutes and is
 * not ours to adjust, so the two numbers coincided with no way to nudge either.
 * The same coincidence was already true on Cloud Run, where `--timeout 900`
 * equals the lease; Queues did not introduce the problem, it removed the last
 * place to hide it.
 *
 * ## Why widen the lease rather than shorten the pass
 *
 * The alternative is a self-imposed deadline inside the handler, aborting the
 * pass before the lease lapses. That works, and it is worse here: it threads an
 * `AbortController` through `AudioProcessingService` and every stage — the one
 * part of this codebase the migration has otherwise left untouched — and it
 * makes correctness depend on our own timer firing and on `finally` running
 * after a hard kill, neither of which is guaranteed.
 *
 * Widening the lease instead makes the platform enforce the ordering. Each
 * runtime already kills the pass at the ceiling; with the lease strictly above
 * it, "the runner stops before its claim expires" holds by construction, with
 * no code in the handler.
 *
 * The cost is the flip side of the same fact: after a hard kill the claim sits
 * unreleased for the margin, so a redelivery is declined until it lapses. That
 * is 5 minutes on a pass that had already run 15 — an ffmpeg run is capped at
 * 120s and every provider call is bounded, so a pass reaching the ceiling at
 * all is pathological, and making the pathological case wait is the right
 * trade against permitting a double write in it.
 *
 * **Exported so a dispatcher can bound its delivery.** Dispatchers derive their
 * deadline from `PROCESSING_EXECUTION_CEILING_MS`, not from this — deriving it
 * from the lease is precisely what produced the zero margin.
 */
export const PROCESSING_LEASE_MS = 20 * 60 * 1000;

/**
 * Recorded as `denoiseModel` when a denoiser succeeds without naming itself.
 *
 * `DenoiserPort.model` is optional — not every denoiser has a model to report
 * — but the STATE field cannot be, because the patch skips `undefined` and a
 * skipped write silently leaves the prior denoiser's name over new bytes.
 * "Something ran and did not say what" is the honest record; absence would
 * read as "no denoise has ever run", which is a different and false claim.
 */
const UNNAMED_DENOISER = 'unnamed';

/** A processing-state patch, as `patchProcessingState` takes it. */
type StatePatch = Partial<Omit<ProcessingState, 'updatedAt'>>;

/** The reason recorded when the pass could not read the audio it was to work on. */
const SOURCE_UNREADABLE = 'the source audio blob could not be read';

/**
 * The class the post's request stored for `stage` (specs/processing-classes.md),
 * spread into a port input. Absent stays an absent key: "no class" means the
 * tenant's providers as configured, which is not the same as either class.
 */
function stageClass(
    processing: ProcessingState | undefined,
    stage: ProcessingStage,
): { processingClass?: ProcessingClass } {
    const processingClass = processing?.classes?.[stage];
    return processingClass ? { processingClass } : {};
}

/**
 * Hints for the transcriber, in priority order
 * (specs/transcript-hints-and-corrections.md § 2.1):
 *
 *  1. the app's per-post `transcribeHints`, chosen deliberately, so first;
 *  2. the post's own trimmed `text`, the cheapest vocabulary there is: a
 *     prompt titled "What should we cover on the Vergecast?" names the word
 *     the audio will say;
 *  3. the tenant's profile vocabulary.
 *
 * Order matters because the adapter cuts to the provider's budget from the
 * end. De-duplication is the adapter's, which knows how it joins them.
 * Spread into the input so no hints is an absent key, not `hints: []`.
 */
export function transcriptionHints(
    perPost: readonly string[] | undefined,
    text: string | undefined,
    vocabulary: readonly string[] | undefined,
): { hints?: string[] } {
    const hints = [...(perPost ?? []), text ?? '', ...(vocabulary ?? [])]
        .map((hint) => hint.trim())
        .filter((hint) => hint.length > 0);
    return hints.length > 0 ? { hints } : {};
}

/**
 * The failure reason stored for a stage: the error's message, bounded.
 *
 * Bounded because a provider error can carry its response body, and this is
 * stored on the post row. The stack is not kept — it names our files, not the
 * cause, and the log line for the same failure has it.
 */
export function stageErrorMessage(err: unknown): string {
    const raw =
        typeof err === 'string'
            ? err
            : err instanceof Error && err.message
              ? err.message
              : 'stage threw without a message';
    return raw.length > MAX_STAGE_ERROR_LENGTH ? `${raw.slice(0, MAX_STAGE_ERROR_LENGTH - 1)}…` : raw;
}

/**
 * AudioProcessingService — runs one post's opted-in audio processing (see specs/enrichment-pipeline.md).
 *
 * Order matters: **denoise first, then transcribe**, so the transcript is
 * produced from the cleaned audio when denoise was requested. Each stage
 * settles the post's `processing` state (`ready`/`failed`/`skipped`) as it
 * finishes, so progress is observable on the read view.
 *
 * When a byte-mutating stage completes, any derived artifact that already
 * exists now describes superseded audio, so it is marked `pending` again and
 * recomputed in the same pass (`reprocess: false` opts out).
 *
 * Idempotent: acts on stages marked `pending` plus that recompute set, so a retried
 * run (Cloud Tasks redelivery) re-does nothing already settled. Denoise
 * output is content-addressed and the transcript is last-write-wins by
 * subject, so even a mid-stage retry converges.
 *
 * That covers SEQUENTIAL retry. Concurrent execution is a separate hazard —
 * two passes reading the same `pending` state both bill for it — and is closed
 * by the lease `process()` claims before doing anything; see
 * `PROCESSING_LEASE_MS` and `claimProcessingLease`.
 *
 * The service performs NO external I/O itself — transcription and denoise are
 * `TranscriberPort`/`DenoiserPort`, and all storage is `AudioProcessingDependencies`.
 */
export class AudioProcessingService {
    /** Derived once from the wired providers; see `capabilitiesOf`. */
    private readonly capabilities: ProcessingCapabilities;

    constructor(
        private readonly deps: AudioProcessingDependencies,
        private readonly providers: ProcessingProviders,
        private readonly logger: Logger = defaultLogger,
        // Defaults to noop for the same reason `logger` defaults to console: a
        // deployment (or test) that wires no webhook keeps working unchanged,
        // and the outbound push is opt-in per tenant. See `settle`.
        private readonly notifier: ProcessingNotifierPort = noopNotifier,
    ) {
        this.capabilities = capabilitiesOf(providers);
    }

    /**
     * Persist a processing-state patch, then fire an outbound `StageSettledEvent`
     * for each stage the patch settled to a TERMINAL status (`ready`/`failed`/
     * `skipped`). Every terminal `patchProcessingState` in `runStages` goes
     * through here so the fire point is single and inherited by every dispatcher.
     *
     * **Write first, notify second.** The store write is the authoritative
     * settle; the webhook is a latency accelerator over it. Ordering the write
     * first means a crash between them loses a NOTIFICATION, not a result — the
     * sweep/next-GET backstops the drop (see `specs/enrichment-webhooks.md`).
     *
     * **Notify never fails the pass.** Each `notify` is individually wrapped:
     * a rejection is logged and swallowed, so a webhook that times out or errors
     * never throws out of `process()`, never fails the stage, never holds the
     * lease. Delivery is best-effort by contract.
     *
     * **Fired in parallel.** A single patch can settle several stages at once
     * (the no-audio path skips all four), and each `notify` may spend its full
     * timeout-and-retry budget against a slow receiver. Awaited sequentially,
     * that budget MULTIPLIES by the stage count and holds the pass — and the
     * lease — for that whole time. The notifications are independent and each
     * swallows its own failure, so dispatching them together bounds the wait to
     * one budget rather than N.
     *
     * **Only terminal stage keys fire.** A patch may also carry non-stage fields
     * (`processedBlobCid`, `waveformPeaks`, …) and the two `pending` recompute/
     * reapply writes; iterating `PROCESSING_STAGES` and gating on the terminal
     * values means those fire nothing, so routing every patch through here is
     * uniform and cannot mis-fire a `pending` transition as a settle.
     */
    private async settle(
        originAppId: string,
        postId: string,
        subject: ProcessingSubject,
        patch: Partial<Omit<ProcessingState, 'updatedAt'>>,
    ): Promise<void> {
        await this.deps.patchProcessingState(originAppId, postId, patch);
        const occurredAt = this.deps.now().toISOString();
        await Promise.all(
            PROCESSING_STAGES.map(async (stage) => {
                const status = patch[stage];
                if (status !== 'ready' && status !== 'failed' && status !== 'skipped') return;
                try {
                    await this.notifier.notify({
                        originAppId,
                        ...(subject.postId !== undefined ? { postId: subject.postId } : {}),
                        uri: subject.uri,
                        stage,
                        status,
                        occurredAt,
                    });
                } catch (err) {
                    this.logger.error(
                        { err, originAppId, postId, stage, status },
                        '[audio-processing] stage-settled webhook failed; swallowed (state already persisted)',
                    );
                }
            }),
        );
    }

    /**
     * Run one post's outstanding processing, under an exclusive lease.
     *
     * The lease is claimed HERE rather than in the worker route so every
     * dispatcher inherits it — the hazard belongs to `process()`, not to a
     * transport. Losing the claim is a normal outcome, not an error: it means
     * another runner is already doing this work (or there is none to do), so
     * this returns cleanly rather than throwing. It is not a failure to retry
     * at once — that would only spin against a held lease — but a transport
     * may hand the job back with a delay, so a holder that dies without
     * releasing does not take the job with it. The queue consumer does exactly
     * that, with delays that outlast the lease (`declinedRetryDelaySeconds` in
     * core-api's `lib/process-audio-job.ts`).
     *
     * Returns whether this call ACQUIRED the lease and ran the stages (`true`)
     * or found it already held / nothing to claim and did nothing (`false`).
     * Neither is an error, but the two are not the same event, and an
     * at-least-once queue makes the declined case a routine redelivery rather
     * than an edge. The boolean is what lets the worker tell them apart: it
     * acks a pass that ran, and hands a declined one back with a delay while
     * `hasPendingWork` says there is something to come back for. Note that each
     * delayed hand-back counts toward the consumer's `max_retries`.
     */
    async process(originAppId: string, postId: string): Promise<boolean> {
        const leaseUntil = new Date(this.deps.now().getTime() + PROCESSING_LEASE_MS);
        if (!(await this.deps.claimProcessingLease(originAppId, postId, leaseUntil))) {
            this.logger.info(
                { originAppId, postId },
                '[audio-processing] lease not acquired; another runner holds it or there is nothing to process',
            );
            return false;
        }
        try {
            await this.runStages(originAppId, postId);
            return true;
        } finally {
            // Released even when a stage threw, so the post is immediately
            // reprocessable rather than parked for the rest of the TTL. The
            // stage's own state was already settled `failed` by the block that
            // threw; this only gives back the claim.
            //
            // Passing the claimed `leaseUntil` fences the release: if this
            // pass outlived its own lease and another runner took over, the
            // stored lease is no longer ours and the release does nothing
            // rather than clearing theirs.
            await this.deps.releaseProcessingLease(originAppId, postId, leaseUntil);
        }
    }

    /**
     * Whether the post still exists with a stage `pending`. Asked after `process()`
     * declines, to tell a lease held by another runner (worth coming back to) from a
     * post that was deleted or already settled (not).
     */
    async hasPendingWork(originAppId: string, postId: string): Promise<boolean> {
        const processing = (await this.deps.getPostById(originAppId, postId))?.processing;
        return !!processing && PROCESSING_STAGES.some((stage) => processing[stage] === 'pending');
    }

    private async runStages(originAppId: string, postId: string): Promise<void> {
        const post = await this.deps.getPostById(originAppId, postId);
        // Nothing to do: post gone/cross-tenant, or no processing was requested.
        if (!post || !post.processing) return;
        const subject = this.subjectOf(post);

        const audioCid = post.embed?.audio?.ref?.$link;
        // A post with processing requested but no audio: settle every pending
        // stage as skipped (there's nothing to process).
        if (!audioCid) {
            await this.settlePendingAsSkipped(originAppId, postId, post);
            return;
        }

        // Byte-mutating stages form an ORDERED CHAIN (denoise → trim) that
        // composes into one variant, so re-running any link decides both where
        // to read from and which other links must re-run.
        //
        // Find the earliest link that is pending. Everything from there on has
        // to run: an earlier stage re-running changes the input to every later
        // one, so a later stage sitting `ready` describes audio that no longer
        // exists — the same argument as derived recompute below, applied within
        // the chain instead of after it.
        // Only links this deployment can actually RUN drive composition. A
        // pending link with no runner cannot rebuild anything, so letting it
        // set the restart point would reset the source to the original, settle
        // itself `skipped`, and re-run the later links over raw audio —
        // destroying a good variant and putting nothing in its place. It
        // settles `skipped` below without taking part.
        const firstPending = BYTE_MUTATING_STAGES.findIndex(
            (stage) => post.processing?.[stage] === 'pending' && this.capabilities[stage],
        );

        // Re-running the chain's FIRST link rebuilds from the original: its own
        // prior output is what the variant holds, and denoising already
        // denoised audio compounds artifacts and bills a second time. Re-running
        // a LATER link starts from the variant, which already holds every
        // earlier link's output — reading the original there would silently
        // discard them (a trim-only re-run would drop the denoise).
        //
        // No link pending at all is the idempotent-retry case (denoise settled
        // last pass, transcribe still pending); it must not fall back to the
        // noisy original either.
        const sourceCid = firstPending !== 0 && post.processing.processedBlobCid
            ? post.processing.processedBlobCid
            : audioCid;

        // Ready links after the first pending one are re-applied, not skipped.
        // Only `pending` (requested) and `ready` (previously applied, and whose
        // input just changed) qualify — a `skipped` or `failed` link stays that
        // way rather than being silently activated by a neighbour's re-run.
        const chainToRun: ProcessingStage[] =
            firstPending === -1
                ? []
                : BYTE_MUTATING_STAGES.slice(firstPending).filter((stage) => {
                      const status = post.processing?.[stage];
                      return (
                          (status === 'pending' || status === 'ready') && this.capabilities[stage]
                      );
                  });

        // A pending link with no runner settles `skipped`: accurate, because
        // nothing was ever produced for it. This is the one place that happens
        // now, so the stage blocks below can assume their provider exists.
        const unrunnable: ProcessingStageMap = {};
        for (const stage of BYTE_MUTATING_STAGES) {
            if (post.processing[stage] === 'pending' && !this.capabilities[stage]) {
                unrunnable[stage] = 'skipped';
            }
        }
        if (Object.keys(unrunnable).length > 0) {
            await this.settle(originAppId, postId, subject, unrunnable);
        }

        // A `ready` link the chain would re-apply but cannot run is left alone,
        // never downgraded — the #42 rule, applied inside the chain. The
        // variant is missing that link and the state still says `ready`, so
        // like there, the log is the only record.
        const strandedChain = firstPending === -1
            ? []
            : BYTE_MUTATING_STAGES.slice(firstPending).filter(
                  (stage) => post.processing?.[stage] === 'ready' && !this.capabilities[stage],
              );
        if (strandedChain.length > 0) {
            this.logger.warn(
                { originAppId, postId, stages: strandedChain },
                '[audio-processing] chain re-ran without a runner for a ready link; variant is missing it',
            );
        }
        const sourceBytes = await this.deps.readBlobBytes(originAppId, sourceCid);
        // The mime type must describe the bytes actually read. A provider may
        // transcode (ElevenLabs Voice Isolator returns MP3 whatever it is
        // given), so the variant's type is recorded on the state rather than
        // assumed to match the original embed.
        const originalMime = post.embed?.audio?.mimeType ?? 'application/octet-stream';
        const sourceMime = sourceCid === post.processing.processedBlobCid
            ? post.processing.processedMimeType ?? originalMime
            : originalMime;
        // Audio the transcriber reads — reassigned to the cleaned variant if
        // denoise runs in THIS pass, so transcription always uses the best audio.
        let working: { bytes: Uint8Array; mimeType: string } | null = sourceBytes
            ? { bytes: sourceBytes, mimeType: sourceMime }
            : null;

        // Set when a byte-mutating stage produces a NEW variant in this pass,
        // which is what invalidates the derived artifacts below.
        let variantChanged = false;

        // Every variant written for this post, superseded ones included, so a
        // delete can find them all (specs/deletion.md § 1.1). Read-modify-write
        // is safe here: the lease makes this the only pass running for the post.
        const derivedBlobCids = [...(post.processing.derivedBlobCids ?? [])];
        const recordDerived = (cid: string): string[] => {
            if (!derivedBlobCids.includes(cid)) derivedBlobCids.push(cid);
            return [...derivedBlobCids];
        };

        // Why each stage last failed. Kept as a whole map for the pass and
        // written back whole, because the store's patch is a shallow merge:
        // writing `errors: { trim }` would drop a recorded `denoise`. Safe for
        // the same reason as `derivedBlobCids` above — the lease.
        const errors: ProcessingStageErrors = { ...(post.processing.errors ?? {}) };
        const failed = (stage: ProcessingStage, err: unknown): StatePatch => {
            // No provider in the stage's list accepts this clip (too short for
            // every denoiser, say). Nothing went wrong and a redrive would end
            // the same way, so it settles `skipped`, not `failed`, and does not
            // land in the failed list. Its reason is not stored yet: that is a
            // contract change (specs/processing-profiles.md § 5, phase 3).
            if (err instanceof NoEligibleProviderError) {
                this.logger.info({ stage, reasons: err.reasons }, '[audio-processing] no eligible provider; stage skipped');
                const patch: StatePatch = { ...cleared(stage) };
                patch[stage] = 'skipped';
                return patch;
            }
            errors[stage] = { message: stageErrorMessage(err), at: this.deps.now() };
            const patch: StatePatch = { errors: { ...errors } };
            patch[stage] = 'failed';
            return patch;
        };
        // A stage that now succeeds stops carrying its old reason. Empty when
        // there was none, so a clean pass writes nothing extra.
        const cleared = (stage: ProcessingStage): StatePatch => {
            if (!errors[stage]) return {};
            delete errors[stage];
            return { errors: { ...errors } };
        };

        // A `ready` link being re-applied is marked `pending` BEFORE it runs,
        // for the same reason derived recompute is: if this pass dies partway,
        // a retry must find outstanding work. Left `ready`, it would compute
        // `firstPending === -1` on the retry and re-run nothing, stranding a
        // variant that is missing that link forever.
        const reapplied: ProcessingStageMap = {};
        for (const stage of chainToRun) {
            if (post.processing[stage] === 'ready') reapplied[stage] = 'pending';
        }
        if (Object.keys(reapplied).length > 0) {
            await this.settle(originAppId, postId, subject, reapplied);
        }

        // --- Denoise (first, so transcription can use the cleaned audio) ---
        if (chainToRun.includes('denoise')) {
            // Non-null: `chainToRun` is filtered by capability, and `denoise`
            // capability IS the denoiser's presence. The no-runner case settled
            // `skipped` above.
            const denoiser = this.providers.denoiser!;
            if (!working) {
                await this.settle(originAppId, postId, subject, failed('denoise', SOURCE_UNREADABLE));
            } else {
                try {
                    const cleaned = await denoiser.denoise({
                        bytes: working.bytes,
                        mimeType: working.mimeType,
                        durationMs: post.embed?.durationMs,
                        ...stageClass(post.processing, 'denoise'),
                    });
                    const processedBlobCid = await this.deps.writeDerivedBlob(
                        originAppId,
                        cleaned.bytes,
                        cleaned.mimeType,
                        derivedSpace(post),
                    );
                    working = { bytes: cleaned.bytes, mimeType: cleaned.mimeType };
                    variantChanged = true;
                    await this.settle(originAppId, postId, subject, {
                        ...cleared('denoise'),
                        denoise: 'ready',
                        processedBlobCid,
                        derivedBlobCids: recordDerived(processedBlobCid),
                        // Recorded because providers transcode: without it a
                        // later pass would read these bytes under the ORIGINAL
                        // embed's mime type.
                        processedMimeType: cleaned.mimeType,
                        // Always written, never conditional on the provider
                        // naming itself. The patch skips `undefined` keys, so
                        // omitting it would leave a PREVIOUS denoiser's name
                        // describing bytes it did not produce — now a reachable
                        // state, since per-stage selection exists precisely so
                        // one post can meet two denoisers.
                        denoiseModel: cleaned.model ?? UNNAMED_DENOISER,
                    });
                } catch (err) {
                    await this.settle(originAppId, postId, subject, failed('denoise', err));
                }
            }
        }

        // --- Trim (after denoise: silence detection needs the noise floor gone) ---
        //
        // Composes into the SAME processedBlobCid rather than adding a second
        // variant: `working` already holds the denoised bytes when denoise ran
        // in this pass, so trimming them chains the two byte-mutating stages
        // into one artifact.
        if (chainToRun.includes('trim')) {
            // Non-null for the same reason as the denoiser above.
            const trimmer = this.providers.trimmer!;
            if (!working) {
                await this.settle(originAppId, postId, subject, failed('trim', SOURCE_UNREADABLE));
            } else {
                try {
                    const trimmed = await trimmer.trim({
                        bytes: working.bytes,
                        mimeType: working.mimeType,
                        ...stageClass(post.processing, 'trim'),
                    });
                    const processedBlobCid = await this.deps.writeDerivedBlob(
                        originAppId,
                        trimmed.bytes,
                        trimmed.mimeType,
                        derivedSpace(post),
                    );
                    working = { bytes: trimmed.bytes, mimeType: trimmed.mimeType };
                    variantChanged = true;
                    await this.settle(originAppId, postId, subject, {
                        ...cleared('trim'),
                        trim: 'ready',
                        processedBlobCid,
                        derivedBlobCids: recordDerived(processedBlobCid),
                        processedMimeType: trimmed.mimeType,
                        // The first stage that makes the variant's duration
                        // genuinely differ from the record's immutable
                        // `embed.durationMs`. Step 7 reconciles the two.
                        processedDurationMs: trimmed.durationMs,
                    });
                } catch (err) {
                    await this.settle(originAppId, postId, subject, failed('trim', err));
                }
            }
        }

        // --- Auto-recompute of derived artifacts ---
        //
        // A completed byte-mutating stage supersedes the audio every derived
        // artifact describes: the transcript is of sound that is no longer
        // served. Derived stages are pure functions of the variant, so
        // recomputing is always the correct response to it changing.
        //
        // This cannot cascade. The recompute set is drawn from DERIVED_STAGES,
        // and no byte-mutating stage reads a derived artifact, so a recompute
        // can never mark byte-mutating work pending and retrigger this branch.
        //
        // `reprocess: false` opts out, leaving the stale artifact and its
        // `ready` status in place — the app's explicit choice not to re-bill.
        //
        // `post.processing?.` rather than `post.processing.`: the line-48 guard
        // narrows in the method body, but TS discards that narrowing inside a
        // callback, since the property is mutable and the callback could run
        // later. Same reason as the `.some()` above. Removing it does not
        // compile.
        const supersededSet = new Set<(typeof DERIVED_STAGES)[number]>(
            variantChanged && post.processing.reprocess !== false
                ? DERIVED_STAGES.filter((stage) => post.processing?.[stage] === 'ready')
                : [],
        );

        // Phase 1 `assess` reads the transcript, so a transcript that runs in
        // this pass invalidates an existing `ready` assessment even when no
        // byte-mutating stage ran (specs/assess-stage.md §3.2).
        const transcribeWillRun =
            (post.processing.transcribe === 'pending' || supersededSet.has('transcribe')) &&
            this.hasRunnerFor('transcribe');
        if (
            transcribeWillRun &&
            post.processing.reprocess !== false &&
            post.processing.assess === 'ready'
        ) {
            supersededSet.add('assess');
        }
        const superseded = [...supersededSet];

        // A stage this deployment cannot run is excluded rather than marked
        // pending. Marking it would settle it `skipped` below, downgrading a
        // `ready` stage to "never attempted" while its now-stale artifact stays
        // readable — the state would be strictly less true than leaving it
        // alone. Same end state as `reprocess: false`, reached for a different
        // reason. Reachable as soon as a byte-mutating stage runs locally
        // (trim, step 5), since that sets `variantChanged` with no API key and
        // so no transcriber.
        const recompute = superseded.filter((stage) => this.hasRunnerFor(stage));

        // Logged because the state cannot record it: the stage stays `ready`
        // over an artifact that no longer matches the audio, and nothing
        // distinguishes it from a fresh one. Recompute only re-fires when the
        // variant changes again, so restoring the provider does not repair
        // these on its own — this line is the only way to enumerate them.
        const stranded = superseded.filter((stage) => !this.hasRunnerFor(stage));
        if (stranded.length > 0) {
            this.logger.warn(
                { originAppId, postId, stages: stranded },
                '[audio-processing] variant changed but no runner; leaving stale artifact ready',
            );
        }

        if (recompute.length > 0) {
            const patch: ProcessingStageMap = {};
            for (const stage of recompute) patch[stage] = 'pending';
            // Written BEFORE the re-run, not after. If this pass dies here, a
            // retry must find outstanding work rather than a `ready` transcript
            // of audio that no longer exists.
            await this.settle(originAppId, postId, subject, patch);
        }

        // --- Transcribe (uses the cleaned audio when denoise produced it) ---
        let transcribeOutcome: 'not-run' | 'ready' | 'failed' | 'skipped' = 'not-run';
        let freshTranscriptText: string | undefined;
        if (post.processing.transcribe === 'pending' || recompute.includes('transcribe')) {
            if (!this.providers.transcriber) {
                transcribeOutcome = 'skipped';
                await this.settle(originAppId, postId, subject, { transcribe: 'skipped' });
            } else if (!working) {
                transcribeOutcome = 'failed';
                await this.settle(originAppId, postId, subject, failed('transcribe', SOURCE_UNREADABLE));
            } else {
                try {
                    const result = await this.providers.transcriber.transcribe({
                        bytes: working.bytes,
                        mimeType: working.mimeType,
                        durationMs: post.embed?.durationMs,
                        langHint: post.langs?.[0],
                        ...stageClass(post.processing, 'transcribe'),
                        ...transcriptionHints(
                            post.processing.transcribeHints,
                            post.text,
                            this.providers.transcribeVocabulary,
                        ),
                    });
                    await this.deps.saveTranscript(originAppId, {
                        id: this.deps.newTranscriptId(),
                        subject: { uri: subject.uri, cid: post.cid },
                        transcript: result.transcript,
                        lang: result.lang,
                        model: result.model,
                        ...(result.hinted ? { hinted: true } : {}),
                        createdAt: this.deps.now(),
                    });
                    freshTranscriptText = transcriptTextOf(result.transcript);
                    transcribeOutcome = 'ready';
                    await this.settle(originAppId, postId, subject, { ...cleared('transcribe'), transcribe: 'ready' });
                } catch (err) {
                    transcribeOutcome = err instanceof NoEligibleProviderError ? 'skipped' : 'failed';
                    await this.settle(originAppId, postId, subject, failed('transcribe', err));
                }
            }
        }

        // --- Assess (Phase 1 reads the transcript; runs after transcribe) ---
        if (post.processing.assess === 'pending' || recompute.includes('assess')) {
            if (!this.providers.assessor) {
                await this.settle(originAppId, postId, subject, { assess: 'skipped' });
            } else if (transcribeOutcome === 'failed') {
                await this.settle(
                    originAppId,
                    postId,
                    subject,
                    failed('assess', 'transcribe failed in this pass, so there was no transcript to assess'),
                );
            } else if (transcribeOutcome === 'skipped') {
                await this.settle(originAppId, postId, subject, { assess: 'skipped' });
            } else {
                let transcriptText: string | null;
                if (transcribeOutcome === 'ready') {
                    transcriptText = freshTranscriptText ?? '';
                } else {
                    const existing = await this.deps.getTranscriptBySubjectUri?.(
                        originAppId,
                        subject.uri,
                    );
                    transcriptText = existing ? transcriptTextOf(existing.transcript) : null;
                }

                if (transcriptText === null) {
                    await this.settle(originAppId, postId, subject, { assess: 'skipped' });
                } else {
                    try {
                        const configuredSets =
                            this.providers.assessSets && this.providers.assessSets.length > 0
                                ? this.providers.assessSets
                                : [ASSESS_QUESTION_SETS.quality!];
                        const { sets, questions } = questionsForPost(
                            configuredSets,
                            post.kind === 'reply',
                        );

                        let parent: { text?: string; transcript?: string } | undefined;
                        if (
                            post.kind === 'reply' &&
                            post.reply?.parent.uri &&
                            questions.some((q) => q.appliesTo === 'reply')
                        ) {
                            const ctx = await this.deps.getParentContextByUri?.(
                                originAppId,
                                normalizeAtUri(post.reply.parent.uri),
                            );
                            if (ctx) parent = ctx;
                        }

                        const result = await this.providers.assessor.assess({
                            text: transcriptText,
                            ...(parent ? { parent } : {}),
                            questions,
                            ...stageClass(post.processing, 'assess'),
                        });

                        const answers = questions.map((q) => {
                            const ans = result.answers[q.id];
                            if (!ans) {
                                throw new Error(
                                    `[assess] adapter omitted answer for question "${q.id}"`,
                                );
                            }
                            return {
                                id: q.id,
                                top: ans.top,
                                distribution: toPerMilleDistribution(ans.distribution),
                            };
                        });

                        await this.deps.saveAssessment?.(originAppId, {
                            id:
                                this.deps.newAssessmentId?.() ??
                                this.deps.newTranscriptId(),
                            subject: { uri: subject.uri, cid: post.cid },
                            sets,
                            answers,
                            model: result.model,
                            createdAt: this.deps.now(),
                        });
                        await this.settle(originAppId, postId, subject, { ...cleared('assess'), assess: 'ready' });
                    } catch (err) {
                        await this.settle(originAppId, postId, subject, failed('assess', err));
                    }
                }
            }
        }

        // --- Waveform (peaks over the same variant the transcript describes) ---
        //
        // Independent of transcribe: both are derived, neither reads the
        // other's artifact, so a transcriber failure above must not suppress
        // peaks. They are sequential here only because there is no reason to
        // add concurrency to a path that is about to move behind a queue.
        if (post.processing.waveform === 'pending' || recompute.includes('waveform')) {
            if (!this.providers.waveform) {
                await this.settle(originAppId, postId, subject, { waveform: 'skipped' });
            } else if (!working) {
                await this.settle(originAppId, postId, subject, failed('waveform', SOURCE_UNREADABLE));
            } else {
                try {
                    const result = await this.providers.waveform.waveform({
                        bytes: working.bytes,
                        mimeType: working.mimeType,
                        ...stageClass(post.processing, 'waveform'),
                    });
                    // Peaks and status in ONE patch. Split across two, a crash
                    // between them leaves `ready` over absent peaks — a state
                    // the view would read as "processed waveform available"
                    // and then find nothing, with no pending stage left to
                    // make a retry fix it.
                    await this.settle(originAppId, postId, subject, {
                        ...cleared('waveform'),
                        waveform: 'ready',
                        waveformPeaks: result.peaks,
                    });
                } catch (err) {
                    await this.settle(originAppId, postId, subject, failed('waveform', err));
                }
            }
        }
    }

    /**
     * Whether this deployment can actually run a derived stage. Only consulted
     * for the recompute set: an explicitly requested stage with no runner still
     * settles `skipped`, which is accurate there — nothing was ever produced.
     *
     * Narrowed to derived stages because that is the only call site; a
     * byte-mutating stage passed here would be a compile error rather than a
     * silently unreachable branch.
     */
    private hasRunnerFor(stage: (typeof DERIVED_STAGES)[number]): boolean {
        return this.capabilities[stage];
    }

    /**
     * What this post is called outside: its URI (the transcript's subject, and
     * every webhook's `uri`) and, for a hosted post, its `postId`. The deps say,
     * because a remote post's URI is a fact read from elsewhere while a hosted
     * post's is built from its authority (specs/audio-service-mode.md §6).
     */
    private subjectOf(post: AudioPostRecord): ProcessingSubject {
        if (this.deps.subjectOf) return this.deps.subjectOf(post);
        return {
            uri: `at://${this.deps.getAppDid(post.originAppId)}/dev.antiphony.audio.post/${post.id}`,
            postId: post.id,
        };
    }

    /** Settle any still-pending stage as skipped (used when the post has no audio). */
    private async settlePendingAsSkipped(
        originAppId: string,
        postId: string,
        post: AudioPostRecord,
    ): Promise<void> {
        const state = post.processing;
        if (!state) return;
        const subject = this.subjectOf(post);
        // Every stage, not just the implemented ones — a stage this deployment
        // cannot run must still settle rather than sit `pending` forever.
        const patch: ProcessingStageMap = {};
        for (const stage of PROCESSING_STAGES) {
            if (state[stage] === 'pending') patch[stage] = 'skipped';
        }
        if (Object.keys(patch).length > 0) {
            await this.settle(originAppId, postId, subject, patch);
        }
    }
}

/**
 * The marking a derived variant carries: the original's space, authority
 * included, so a variant is private exactly where the original is and turns
 * public with it (specs/audio-service-mode.md §7). An absent authority is the
 * app DID, as on upload.
 */
function derivedSpace(post: AudioPostRecord): ScopedSpaceKey | undefined {
    if (!post.space) return undefined;
    return {
        type: post.space.type,
        skey: post.space.skey,
        ...(post.authority !== undefined ? { authority: post.authority } : {}),
    };
}

function transcriptTextOf(transcript: TimedTranscript): string {
    if (transcript.text !== undefined) return transcript.text;
    return transcript.segments.map((s) => s.text).join(' ').trim();
}
