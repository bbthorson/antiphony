import type { TranscriberPort } from '@antiphony/core/ports/transcription';
import type { DenoiserPort } from '@antiphony/core/ports/audio-denoiser';
import type { TrimmerPort } from '@antiphony/core/ports/audio-trimmer';
import type { WaveformPort } from '@antiphony/core/ports/audio-waveform';
import type { AssessorPort } from '@antiphony/core/ports/assessor';
import type { ProcessingClass } from 'shared/types/processing';
import {
    stubTranscriber,
    stubDenoiser,
    stubTrimmer,
    stubWaveform,
    stubAssessor,
} from '../adapters/outbound/processing/providers.js';
import { elevenLabsApiKey } from '../adapters/outbound/elevenlabs/client.js';
import { elevenLabsTranscriber } from '../adapters/outbound/elevenlabs/transcriber.js';
import { ELEVENLABS_ISOLATION_REQUIRES, elevenLabsDenoiser } from '../adapters/outbound/elevenlabs/denoiser.js';
import { workersAi } from '../adapters/outbound/workers-ai/binding.js';
import { workersAiTranscriber } from '../adapters/outbound/workers-ai/transcriber.js';
import { workersAiAssessor } from '../adapters/outbound/workers-ai/assessor.js';
import { renditionServiceConfig } from '../adapters/outbound/rendition/http.js';
import { httpDenoiser, httpTrimmer, httpWaveform } from '../adapters/outbound/rendition/stages.js';
import { resolveStage, type ProfileStage } from './processing-profile.js';
import { logger } from './logger.js';
import { runChain, type ChainCandidate, type InputFacts, type ProviderManifest } from './provider-chain.js';

/**
 * Per-stage provider registry — which concrete adapter each stage runs.
 *
 * This is the widened form of what `resolveProviders()` used to express with
 * one `if (elevenLabsApiKey())` branch covering two stages at once. Stages now
 * select independently, so a deployment can pair a real transcriber with a
 * different denoiser (or with a stub, while evaluating one of them) without a
 * new branch and a new flag to keep in sync with the key check.
 *
 * Selection reads the processing profile (`processing-profile.ts`,
 * specs/processing-profiles.md), narrowest first:
 *
 *   1. **Tenant** — the tenant's own list and model for the stage.
 *   2. **Deployment** — the profile's `default` for the stage.
 *   3. **Scan** — every available non-`explicitOnly` entry, in registry order.
 *
 * All three are OPS config read off env. The one request-scoped input is a
 * billing class (specs/processing-classes.md), and it can only NARROW the list
 * the operator configured — reorder it, or drop its premium providers — never
 * add to it. A tenant still cannot name a provider or model over the API, so it
 * can never invoke an expensive model the operator did not list for it. See
 * `specs/provider-selection.md` § 5.
 *
 * Nothing here leaks upward. `@antiphony/core` still sees only the four ports,
 * and vendor concepts — model names, endpoints, error codes — stay inside the
 * adapters, per `specs/enrichment-pipeline.md` § Provider policy.
 */

export interface ProviderEntry<T> {
    /** The name this entry answers to in a processing profile's `providers` list. */
    readonly name: string;
    /** Whether this deployment can actually run it right now. */
    available(): boolean;
    /**
     * Never chosen by the default scan — reachable only by an exact env match.
     *
     * Stubs carry this. Without it, a production deployment that lost its API
     * key would slide from `transcribe: 'skipped'` — the truthful state, which
     * the pipeline already handles — to stub transcripts saved as real records
     * against real posts. Honest absence beats plausible garbage, and
     * `ANTIPHONY_PROCESSING_STUB` remains the way to ask for stubs wholesale.
     */
    readonly explicitOnly?: true;
    /**
     * Build the port, optionally bound to a specific model.
     *
     * A factory rather than a fixed instance so a tenant's model can be closed
     * over at WIRING time. That is what keeps per-tenant model selection inside
     * the provider policy: the model never crosses the port, so
     * `@antiphony/core` still names no vendor model.
     */
    create(model?: string): T;
    /**
     * Whether `create` does anything with `model`. Entries without it reject a
     * tenant model override loudly instead of accepting one it would ignore —
     * silence there leaves an operator believing a tenant runs a model it never
     * sees, the same class of lie as a capability that advertises `true` and
     * fails every post.
     */
    readonly acceptsModel?: true;
    /**
     * What this provider accepts, and its billing class
     * (specs/processing-profiles.md § 2.1). Selection skips a provider whose
     * requirements a clip does not meet, so these must be the limits the
     * provider really enforces, not guesses: an empty `requires` means none
     * are known.
     */
    readonly manifest: ProviderManifest;
}

/** A provider with no known input limits. */
const UNCONSTRAINED: ProviderManifest = { class: 'standard', requires: {} };

/**
 * Order matters: the default scan takes the first AVAILABLE non-explicitOnly
 * entry, so these lists are preference order for a deployment that names no
 * provider.
 */

// `workers-ai` leads the scan: when the Worker has its `AI` binding,
// transcription runs on Cloudflare (Whisper) with no vendor key. Set
// `"transcribe": { "providers": ["elevenlabs"] }` in the profile to keep Scribe on a deployment that has
// both. Where the binding is never set (tests, a harness), the scan falls
// through to ElevenLabs exactly as before.
const TRANSCRIBERS: ProviderEntry<TranscriberPort>[] = [
    {
        name: 'workers-ai',
        available: () => !!workersAi(),
        create: (model) => workersAiTranscriber(model),
        acceptsModel: true,
        manifest: UNCONSTRAINED,
    },
    {
        name: 'elevenlabs',
        available: () => !!elevenLabsApiKey(),
        create: (model) => elevenLabsTranscriber(model),
        acceptsModel: true,
        manifest: { class: 'premium', requires: {} },
    },
    { name: 'stub', available: () => true, explicitOnly: true, create: () => stubTranscriber, manifest: UNCONSTRAINED },
];

// No `acceptsModel`: `/audio-isolation` takes no `model_id`, so there is
// nothing to select between and a tenant naming one is told rather than
// silently ignored.
//
// `rnnoise` is the open denoiser on the transcode backend (`apps/audio-rendition`
// `/denoise`). It comes AFTER ElevenLabs on purpose: a deployment that has an
// ElevenLabs key keeps voice isolation for every clip that fits it, and clips
// that do not (under 4.6 s, say) fall through to RNNoise. One without a key,
// which used to have no denoiser at all, gets RNNoise for everything.
// `"denoise": { "providers": ["rnnoise"] }` in the profile chooses it on a deployment that
// has both. It has no `acceptsModel` either: the model is a file in the image,
// swapped with `ANTIPHONY_RNNOISE_MODEL` on the service, not per tenant.
const DENOISERS: ProviderEntry<DenoiserPort>[] = [
    {
        name: 'elevenlabs',
        available: () => !!elevenLabsApiKey(),
        create: () => elevenLabsDenoiser,
        manifest: { class: 'premium', requires: ELEVENLABS_ISOLATION_REQUIRES },
    },
    {
        name: 'rnnoise',
        available: () => stageBackend(),
        create: () => httpDenoiser(stageConfig(), logger),
        manifest: UNCONSTRAINED,
    },
    { name: 'stub', available: () => true, explicitOnly: true, create: () => stubDenoiser, manifest: UNCONSTRAINED },
];

// Trim and waveform (and RNNoise denoise, above) need ffmpeg, and none can run
// in-process any more: a Worker cannot spawn a subprocess. Both now go over HTTP
// to `apps/audio-rendition`, which is why their availability is the same
// question — "is a transcode backend configured" — rather than the old "is a
// binary present".
//
// That coupling is real (one service, two stages) and is expressed by sharing
// `renditionServiceConfig()`, not by sharing a branch, so the two remain
// independently selectable. Unconfigured, both resolve unavailable and
// `resolveInitialProcessing` settles them `skipped` — the same honest state the
// old missing-binary case produced.
//
// Note this REPLACED an install seam. While these adapters reached
// `node:child_process` they had to be injected by the Node entry point, because
// importing them would have put `ffmpeg-static` in the Worker bundle. A `fetch`
// is portable, so the entries live here like every other one.
const stageBackend = () => !!renditionServiceConfig().config;

/** The configured backend, or a throw — guarded by `available()` at every call site. */
function stageConfig() {
    const resolved = renditionServiceConfig();
    if (!resolved.config) {
        throw new Error('[provider-registry] no transcode backend configured for this stage');
    }
    return resolved.config;
}

const TRIMMERS: ProviderEntry<TrimmerPort>[] = [
    {
        name: 'service',
        available: stageBackend,
        create: () => httpTrimmer(stageConfig(), logger),
        manifest: UNCONSTRAINED,
    },
    { name: 'stub', available: () => true, explicitOnly: true, create: () => stubTrimmer, manifest: UNCONSTRAINED },
];

const WAVEFORMS: ProviderEntry<WaveformPort>[] = [
    {
        name: 'service',
        available: stageBackend,
        create: () => httpWaveform(stageConfig(), logger),
        manifest: UNCONSTRAINED,
    },
    { name: 'stub', available: () => true, explicitOnly: true, create: () => stubWaveform, manifest: UNCONSTRAINED },
];

const ASSESSORS: ProviderEntry<AssessorPort>[] = [
    {
        name: 'workers-ai',
        available: () => !!workersAi(),
        create: (model) => workersAiAssessor(model),
        acceptsModel: true,
        manifest: UNCONSTRAINED,
    },
    { name: 'stub', available: () => true, explicitOnly: true, create: () => stubAssessor, manifest: UNCONSTRAINED },
];

/**
 * Resolve one stage's ordered provider list (specs/processing-profiles.md § 3).
 *
 * With no list in the profile for this stage, the list is every available
 * non-`explicitOnly` entry, in registry order. The first one is what the old
 * scan picked, so for any clip it fits nothing changes; the later ones are
 * reached only when a clip does not fit the ones before (see `runChain`), never
 * because a call failed.
 *
 * With a list (the tenant's, else the default's), each name is checked:
 *
 *   - **Unknown** — logged at `error` and dropped. A typo must not be quiet.
 *   - **Not available on this deployment** — logged at `error` and dropped
 *     (spec § 6 decision 4), so one missing key does not take the stage down
 *     when the next provider would have served. Dropping is the safety net;
 *     reporting it before a deploy goes green is phase 3 (spec § 4.2).
 *   - **`stub`** — allowed: naming it is the only way to reach it.
 *
 * A list with nothing left leaves the stage unavailable, which
 * `resolveInitialProcessing` settles `skipped`. It never falls back to the
 * default's list or the scan: that would overrule the operator's explicit
 * choice without a word (provider-selection § 6.4).
 */
function select<T>(
    entries: ProviderEntry<T>[],
    stage: ProfileStage,
    originAppId: string | undefined,
): ChainCandidate<T>[] | undefined {
    const { providers, model, source } = resolveStage(stage, originAppId);

    if (!providers) {
        const listed = entries.filter((candidate) => !candidate.explicitOnly && candidate.available());
        return listed.length > 0 ? build(listed, stage, model, originAppId) : undefined;
    }

    const listed: ProviderEntry<T>[] = [];
    for (const name of providers) {
        const entry = entries.find((candidate) => candidate.name === name);
        if (!entry) {
            logger.error(
                { source, originAppId, requested: name, known: entries.map((candidate) => candidate.name) },
                '[audio-processing] unknown provider in profile — dropped from the list',
            );
        } else if (!entry.available()) {
            logger.error(
                { source, originAppId, requested: name },
                '[audio-processing] provider in profile is not configured on this deployment — dropped from the list',
            );
        } else {
            listed.push(entry);
        }
    }
    if (listed.length === 0) {
        logger.error({ source, originAppId, stage }, '[audio-processing] no usable provider in profile — stage disabled');
        return undefined;
    }
    return build(listed, stage, model, originAppId);
}

/**
 * Build each listed port. A model goes to the FIRST entry that takes a model
 * (processing-profiles § 2.2), never to every one: model ids are
 * provider-specific, and a Whisper id handed to Scribe would be an error.
 *
 * A model no listed entry can take is reported rather than silently dropped.
 * The stage still runs — an ignorable model is not a reason to deny a tenant
 * transcription — but on the providers' own defaults, and the operator is told
 * rather than left believing the setting took effect.
 */
function build<T>(
    entries: ProviderEntry<T>[],
    stage: ProfileStage,
    model: string | undefined,
    originAppId: string | undefined,
): ChainCandidate<T>[] {
    const modelTaker = model === undefined ? undefined : entries.find((entry) => entry.acceptsModel);
    if (model !== undefined && !modelTaker) {
        logger.error(
            { stage, originAppId, providers: entries.map((entry) => entry.name), model },
            '[audio-processing] profile names a model for providers that have none — ignored, the provider default is used',
        );
    }
    return entries.map((entry) => ({
        name: entry.name,
        manifest: entry.manifest,
        port: entry.create(entry === modelTaker ? model : undefined),
    }));
}

/** Facts about an audio input, for checking it against provider requirements. */
function audioFacts(input: { bytes: Uint8Array; mimeType: string; durationMs?: number }): InputFacts {
    return { bytes: input.bytes.length, mimeType: input.mimeType, durationMs: input.durationMs };
}

/**
 * A stage's ordered list as the request's class wants it
 * (specs/processing-classes.md § 3):
 *
 *   - **none** — unchanged, which is what every request got before classes.
 *   - **`standard`** — standard providers only. A premium one never runs.
 *   - **`premium`** — premium providers first, then standard ones, each group
 *     in list order. Without the reorder, a list written `["rnnoise",
 *     "elevenlabs"]` would run RNNoise on every clip it accepts, which is every
 *     clip. Standard ones stay behind so a clip no premium provider accepts
 *     still falls through, exactly as it does with no class.
 *
 * The request was refused at the door when the list held no provider of the
 * class (`resolveInitialProcessing`). If the profile changed since, the result
 * here can be empty, and `runChain` settles the stage `skipped` rather than
 * running a class nobody asked for.
 */
export function forClass<T>(
    list: readonly ChainCandidate<T>[],
    processingClass: ProcessingClass | undefined,
): readonly ChainCandidate<T>[] {
    if (processingClass === 'standard') return list.filter((candidate) => candidate.manifest.class === 'standard');
    if (processingClass === 'premium') {
        return [
            ...list.filter((candidate) => candidate.manifest.class === 'premium'),
            ...list.filter((candidate) => candidate.manifest.class !== 'premium'),
        ];
    }
    return list;
}

/**
 * Each `select*` returns ONE port, as before, so `AudioProcessingService` and
 * the four ports are untouched. Behind it is the ordered list, run by
 * `runChain`; a single-entry list is wrapped too, so a clip that does not fit
 * its only provider settles `skipped` without a doomed call.
 */

/** The transcriber this tenant runs, or undefined when the stage is unavailable. */
export function selectTranscriber(originAppId?: string): TranscriberPort | undefined {
    const list = select(TRANSCRIBERS, 'transcribe', originAppId);
    return list && {
        transcribe: (input) =>
            runChain('transcribe', forClass(list, input.processingClass), audioFacts(input), (port) => port.transcribe(input), logger),
    };
}

/** The denoiser this tenant runs, or undefined when the stage is unavailable. */
export function selectDenoiser(originAppId?: string): DenoiserPort | undefined {
    const list = select(DENOISERS, 'denoise', originAppId);
    return list && {
        denoise: (input) =>
            runChain('denoise', forClass(list, input.processingClass), audioFacts(input), (port) => port.denoise(input), logger),
    };
}

/** The trimmer this tenant runs, or undefined when the stage is unavailable. */
export function selectTrimmer(originAppId?: string): TrimmerPort | undefined {
    const list = select(TRIMMERS, 'trim', originAppId);
    return list && {
        trim: (input) =>
            runChain('trim', forClass(list, input.processingClass), audioFacts(input), (port) => port.trim(input), logger),
    };
}

/** The waveform provider this tenant runs, or undefined when unavailable. */
export function selectWaveform(originAppId?: string): WaveformPort | undefined {
    const list = select(WAVEFORMS, 'waveform', originAppId);
    return list && {
        waveform: (input) =>
            runChain('waveform', forClass(list, input.processingClass), audioFacts(input), (port) => port.waveform(input), logger),
    };
}

/** The assessor this tenant runs, or undefined when the stage is unavailable. */
export function selectAssessor(originAppId?: string): AssessorPort | undefined {
    const list = select(ASSESSORS, 'assess', originAppId);
    return list && {
        assess: (input) =>
            runChain(
                'assess',
                forClass(list, input.processingClass),
                input.audio ? audioFacts(input.audio) : {},
                (port) => port.assess(input),
                logger,
            ),
    };
}

const REGISTRIES = {
    transcribe: TRANSCRIBERS,
    denoise: DENOISERS,
    trim: TRIMMERS,
    waveform: WAVEFORMS,
    assess: ASSESSORS,
} satisfies Record<ProfileStage, ProviderEntry<unknown>[]>;

/**
 * The classes this tenant's list for `stage` can serve, `premium` first; empty
 * when the stage is unavailable to it (specs/processing-classes.md § 3.2, § 4).
 * Omit `originAppId` for the deployment default.
 *
 * Reads the same `select` the ports are built from, so it cannot advertise a
 * class the stage would not run. It builds the ports to do so, which is cheap:
 * every factory is a closure over config, with no I/O.
 */
export function stageClasses(stage: ProfileStage, originAppId?: string): ProcessingClass[] {
    const entries: ProviderEntry<unknown>[] = REGISTRIES[stage];
    const list = select(entries, stage, originAppId) ?? [];
    const held = new Set(list.map((candidate) => candidate.manifest.class));
    return (['premium', 'standard'] as const).filter((processingClass) => held.has(processingClass));
}
