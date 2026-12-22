import {
    capabilitiesOf,
    type ProcessingCapabilities,
    type ProcessingProviders,
} from '@antiphony/core/services/audio-processing';
import { resolveQuestionSets } from '@antiphony/core/assess/question-sets';
import type { ProcessingDispatchPort } from '@antiphony/core/ports/processing-dispatch';
import { ServiceError } from 'shared/errors';
import type { ProcessingClassesServed } from 'shared/api-codecs';
import {
    PROCESSING_STAGES,
    type ProcessingClass,
    type ProcessingRequest,
    type ProcessingStage,
    type ProcessingStageMap,
    type ResolvedProcessing,
} from 'shared/types/processing';
import { servicesFor } from '../composition.js';
import {
    stubTranscriber,
    stubDenoiser,
    stubTrimmer,
    stubWaveform,
    stubAssessor,
} from '../adapters/outbound/processing/providers.js';
import {
    selectTranscriber,
    selectDenoiser,
    selectTrimmer,
    selectWaveform,
    selectAssessor,
    stageClasses,
} from './provider-registry.js';
import { resolveStage } from './processing-profile.js';
import { inlineDispatcher } from '../adapters/outbound/dispatch/inline.js';
import { noopDispatcher } from '../adapters/outbound/dispatch/noop.js';
import { logger } from './logger.js';

/**
 * Composition + dispatch seam for audio processing.
 *
 * Resolved per-request off env (like `getOriginAppId`) so tests and per-env
 * config take effect without a module-load singleton:
 *   - `ANTIPHONY_PROCESSING_STUB=true`   → wire the stub providers (dev/tests).
 *   - `ANTIPHONY_{TRANSCRIBER,DENOISER,TRIMMER,WAVEFORM}` → name one stage's
 *     provider explicitly. Unset (the normal case) selects the first available
 *     one, which is what every existing deployment already gets. See
 *     `provider-registry.ts`.
 *   - `ANTIPHONY_PROCESSING_INLINE=true` → wire the inline dispatcher, which
 *     runs processing synchronously inside the request. This is the local/test
 *     trigger.
 *   - Otherwise, when the runtime registered a durable dispatcher → that one.
 *     On Workers it is the Cloudflare Queue (`PROCESSING_QUEUE`), consumed by
 *     the `queue` handler in `worker.ts`. This is production.
 *   - With neither → the noop dispatcher logs and drops.
 *
 * Note the two flags govern DIFFERENT axes and neither implies the other:
 * `_STUB` decides which providers can do the work, `_INLINE` decides who runs
 * it. A deployment with real providers and no dispatcher has capable stages
 * and nowhere to run them — that is the case the noop dispatcher logs.
 */

/**
 * Exported for the queue worker route, which builds its own
 * `AudioProcessingService` outside any request that resolved providers already.
 * Still called per invocation rather than memoized — see the module docstring.
 */
/**
 * Whether the wholesale stub override is in force. Stub wins when explicitly
 * set, so a dev/test env with a real key lying around in the shell cannot
 * accidentally bill a live provider — except in production, where it is
 * refused with a warning.
 */
function stubbed(): boolean {
    if (process.env.ANTIPHONY_PROCESSING_STUB !== 'true') return false;
    if (process.env.NODE_ENV === 'production') {
        logger.warn('[audio-processing] ANTIPHONY_PROCESSING_STUB=true is not permitted in production; ignoring');
        return false;
    }
    return true;
}

export function resolveProviders(originAppId?: string): ProcessingProviders {
    // Still a wholesale override, ahead of any per-stage selection: the
    // per-stage `stub` names in the registry are for mixing one stub into an
    // otherwise real deployment, not for expressing this.
    if (stubbed()) {
        return {
            transcriber: stubTranscriber,
            denoiser: stubDenoiser,
            trimmer: stubTrimmer,
            waveform: stubWaveform,
            assessor: stubAssessor,
            assessSets: resolveQuestionSets(resolveStage('assess', originAppId).sets),
            ...transcribeVocabulary(originAppId),
        };
    }

    // Each stage selects independently from the processing profile — the
    // tenant's list, then the default's, then every available provider (see
    // `provider-registry.ts`). Real
    // providers still select off their API key alone, with no separate enable
    // flag to keep in sync with it: key present ⇒ the stage is available.
    //
    // `originAppId` omitted resolves the DEPLOYMENT-wide wiring, skipping the
    // tenant layer entirely. Every caller in the request path passes it; the
    // parameter is optional only so a caller genuinely outside a tenancy has a
    // meaningful answer rather than having to invent an app id.
    //
    // An absent stage is `undefined` rather than an omitted key, which is the
    // same thing to `capabilitiesOf` (it tests truthiness) and to every
    // consumer of `ProcessingProviders`, whose fields are all optional.
    return {
        transcriber: selectTranscriber(originAppId),
        denoiser: selectDenoiser(originAppId),
        trimmer: selectTrimmer(originAppId),
        waveform: selectWaveform(originAppId),
        assessor: selectAssessor(originAppId),
        assessSets: resolveQuestionSets(resolveStage('assess', originAppId).sets),
        ...transcribeVocabulary(originAppId),
    };
}

/** The tenant's `transcribe.params.vocabulary`, as an absent key when it has none. */
function transcribeVocabulary(originAppId?: string): Pick<ProcessingProviders, 'transcribeVocabulary'> {
    const vocabulary = resolveStage('transcribe', originAppId).vocabulary;
    return vocabulary ? { transcribeVocabulary: vocabulary } : {};
}

/**
 * Which stages this TENANT can actually perform right now.
 *
 * Tenant-scoped, not deployment-scoped, because provider selection is: a tenant
 * pinned to a provider this deployment cannot run has that stage unavailable
 * while its neighbours still do. Answering deployment-wide here would advertise
 * a stage the pinned tenant can never get, and `resolveInitialProcessing` would
 * store `pending` for work nothing will ever perform.
 *
 * Delegates to `capabilitiesOf` rather than mapping providers to stages again:
 * `AudioProcessingService` filters its recompute set through the same function,
 * and a second copy here would let the two disagree — a stage advertised as
 * runnable but never recomputed serves a permanently stale artifact under a
 * `ready` status.
 */
export function processingCapabilities(originAppId?: string): ProcessingCapabilities {
    return capabilitiesOf(resolveProviders(originAppId));
}

/**
 * The classes a tenant can get for `stage`, `premium` first; empty when the
 * stage is unavailable to it. Omit `originAppId` for the deployment default,
 * which is what `describeServer` reports (specs/processing-classes.md § 4).
 *
 * Under the wholesale stub override every stage runs a stub, and stubs are
 * standard, so that is the only class on offer.
 */
function tenantStageClasses(stage: ProcessingStage, originAppId?: string): ProcessingClass[] {
    return stubbed() ? ['standard'] : stageClasses(stage, originAppId);
}

/**
 * Per stage, the classes the deployment default can serve, for
 * `describeServer` (specs/processing-classes.md § 4). A stage the deployment
 * cannot run is absent. Public, so it never reads a tenant's override.
 */
export function deploymentClassesServed(): ProcessingClassesServed {
    const served: ProcessingClassesServed = {};
    for (const stage of PROCESSING_STAGES) {
        const classes = tenantStageClasses(stage);
        if (classes.length > 0) served[stage] = classes;
    }
    return served;
}

/**
 * Refuse a class the tenant's providers cannot serve (specs/processing-classes.md
 * § 3.2), before anything is written. Running the other class instead would
 * deliver, and later bill, something other than what was asked for.
 *
 * A stage unavailable to the tenant is left alone: it settles `skipped` as it
 * always has, and a class adds nothing to that case. Checked for every class
 * sent, requested stage or not, because the classes are stored and govern a
 * later reprocess too.
 */
function assertClassesServed(originAppId: string, request: ProcessingRequest): void {
    for (const [stage, wanted] of Object.entries(request.classes ?? {}) as [ProcessingStage, ProcessingClass | undefined][]) {
        if (!wanted) continue;
        const available = tenantStageClasses(stage, originAppId);
        if (available.length > 0 && !available.includes(wanted)) {
            throw new ServiceError(
                `No ${wanted} provider is configured for ${stage}; available: ${available.join(', ')}`,
                400,
                { stage, requested: wanted, available },
                'PROCESSING_CLASS_UNAVAILABLE',
            );
        }
    }
}

/**
 * Resolve an app's opt-in request into the initial per-stage state to store:
 * `pending` when this tenant can do it, `skipped` when it can't. Returns
 * undefined when nothing was requested.
 */
export function resolveInitialProcessing(
    originAppId: string,
    request: ProcessingRequest | undefined,
    options?: { allowExistingTranscript?: boolean },
): ResolvedProcessing | undefined {
    if (!request || !PROCESSING_STAGES.some((stage) => request[stage])) return undefined;
    assertClassesServed(originAppId, request);
    const caps = processingCapabilities(originAppId);
    const state: ResolvedProcessing = {};
    for (const stage of PROCESSING_STAGES) {
        if (request[stage]) state[stage] = caps[stage] ? 'pending' : 'skipped';
    }
    // Phase 1 `assess` reads the transcript, so on create/register requesting
    // `assess` without a runnable `transcribe` settles `assess` as `skipped`
    // at request time (specs/assess-stage.md §3.3). On reprocess/PATCH, the
    // post may already have a `ready` transcript, so the worker checks it.
    if (
        state.assess === 'pending' &&
        !options?.allowExistingTranscript &&
        state.transcribe !== 'pending'
    ) {
        state.assess = 'skipped';
    }
    // Always written, including the default. `setProcessing` MERGES onto the
    // stored state, so omitting it would let an earlier request's `false`
    // silently govern a later request that never asked to opt out. Absent
    // remains true for posts written before this field existed.
    state.reprocess = request.reprocess !== false;
    // Written only when sent: absent keeps whatever an earlier request stored
    // (the merge), and `[]` is stored as-is, which clears them.
    if (request.transcribeHints) state.transcribeHints = request.transcribeHints;
    // Same rule: absent keeps the stored classes; sent replaces them wholesale.
    if (request.classes) state.classes = request.classes;
    return state;
}

/** True when at least one stage still needs work (i.e. dispatch is worthwhile). */
export function hasPendingStage(state: ProcessingStageMap | undefined): boolean {
    return !!state && PROCESSING_STAGES.some((stage) => state[stage] === 'pending');
}

/**
 * The durable dispatcher for this runtime, if it has one.
 *
 * Installed rather than imported (worker.ts installs the Cloudflare Queues
 * resolver at module load), so this seam does not depend on any one queue
 * vendor's adapter.
 *
 * Returns `undefined` when this deployment has no durable dispatch configured.
 * The resolver owns its OWN misconfiguration reporting: whether a partial
 * config counts as an opt-out or an outage is a property of the queue being
 * configured, not of this seam. (A Queues binding is simply present or absent.)
 *
 * Takes `env` because a Worker's bindings arrive on the invocation, not at
 * module load, so `PROCESSING_QUEUE` cannot be closed over.
 */
export type DurableDispatcherResolver = (
    env?: Record<string, unknown>,
) => ProcessingDispatchPort | undefined;

let resolveDurableDispatcher: DurableDispatcherResolver | undefined;

/** Register this runtime's durable dispatcher resolver. See the type above. */
export function installDurableDispatcher(resolver: DurableDispatcherResolver): void {
    resolveDurableDispatcher = resolver;
}

/**
 * Which dispatcher this deployment runs jobs through. Resolved per-request off
 * env, like `resolveProviders`, so a test can set the flag without a
 * module-load singleton fixing the choice at import time.
 *
 * Takes the tenant because the INLINE dispatcher wires providers eagerly, and
 * those must be the tenant's. The queue dispatchers do not: they only enqueue,
 * and the worker resolves providers for itself on the far side of the queue.
 */
function resolveDispatcher(
    originAppId: string,
    env?: Record<string, unknown>,
): ProcessingDispatchPort {
    // Inline wins, so a developer with queue config in their shell cannot
    // accidentally enqueue against a real queue from a local run — the same
    // precedence, and the same reasoning, as `_STUB` over real providers.
    if (process.env.ANTIPHONY_PROCESSING_INLINE === 'true') {
        if (process.env.NODE_ENV === 'production') {
            logger.warn(
                '[audio-processing] ANTIPHONY_PROCESSING_INLINE=true is not permitted in production; ignoring',
            );
        } else {
            const services = servicesFor(env);
            return inlineDispatcher(
                services.audioProcessingDeps,
                resolveProviders(originAppId),
                logger,
                services.notifier,
                services.remoteProcessingDeps,
            );
        }
    }

    return resolveDurableDispatcher?.(env) ?? noopDispatcher(logger);
}

/**
 * Dispatch processing for a post whose state has already been persisted.
 *
 * **Never throws.** The post is committed by the time this is called and the
 * response has to succeed regardless: a create that 500s because a queue was
 * briefly unreachable would leave the caller retrying a write that already
 * landed. The failure is logged and the stages stay `pending`.
 *
 * Leaving them `pending` is deliberate. It is the truthful state — the work
 * was not attempted — and it stays recoverable, where marking them `failed`
 * would record a permanent verdict about a transient outage. The cost is that
 * nothing currently re-drives a post whose dispatch failed; closing that needs
 * a reconciliation sweep over `pending` posts, which is its own piece of work
 * and is not part of this seam.
 */
export async function dispatchProcessing(
    originAppId: string,
    postId: string,
    env?: Record<string, unknown>,
): Promise<void> {
    try {
        await resolveDispatcher(originAppId, env).dispatch({ originAppId, postId });
    } catch (err) {
        logger.error({ err, postId, originAppId }, '[audio-processing] dispatch failed');
    }
}

/**
 * Dispatch processing for a remote post (specs/audio-service-mode.md §6),
 * keyed by its URI. Never throws, for the reason `dispatchProcessing` gives.
 */
export async function dispatchRemoteProcessing(
    originAppId: string,
    remoteUri: string,
    env?: Record<string, unknown>,
): Promise<void> {
    try {
        await resolveDispatcher(originAppId, env).dispatch({ originAppId, remoteUri });
    } catch (err) {
        logger.error({ err, remoteUri, originAppId }, '[audio-processing] dispatch failed');
    }
}
