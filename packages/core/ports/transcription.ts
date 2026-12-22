import type { ProcessingClass } from 'shared/types/processing';
import type { TimedTranscript } from 'shared/types/audio';

/**
 * Audio bytes handed to a transcriber. The service reads them from the blob
 * store (the denoised variant when denoise ran, else the original).
 */
export interface TranscriptionInput {
    bytes: Uint8Array;
    mimeType: string;
    /** Duration hint (ms), when known — lets a provider bound its request. */
    durationMs?: number;
    /** BCP-47 language hint (the post's first `langs` entry), when present. */
    langHint?: string;
    /**
     * Words or phrases the audio is likely to contain, in priority order:
     * names and terms a general model would mishear ("Vergecast", not
     * "Virtual Gas"): the app's per-post hints, then the post's own `text`,
     * then the tenant's vocabulary (specs/transcript-hints-and-corrections.md
     * § 2.1).
     *
     * Vocabulary, not a vendor concept, so it may cross the port (a model name
     * may not). Advisory: a provider with no way to use it ignores it.
     */
    hints?: readonly string[];
    /**
     * The billing class the request asked for (specs/processing-classes.md),
     * absent when it named none. Selection in composition reads it; an adapter
     * ignores it. Not a vendor concept, so the provider policy holds.
     */
    processingClass?: ProcessingClass;
}

export interface TranscriptionResult {
    transcript: TimedTranscript;
    /** BCP-47 language the provider detected/used, if it reports one. */
    lang?: string;
    /** Provider/model identifier, recorded as transcript provenance. */
    model: string;
    /**
     * True when the provider actually used `hints`. Reported by the adapter,
     * not inferred from the input, because a provider with no hint parameter
     * ignores them, and the transcript record must not claim otherwise.
     */
    hinted?: boolean;
}

/**
 * TranscriberPort — the portable contract for turning audio into a timed
 * transcript. Pure interface: concrete providers (Gemini, a dedicated ASR, a
 * dev stub) live in the outbound adapters, never in `@antiphony/core`.
 *
 * Note on timings: the `TimedTranscript` shape asks for `{ startMs, endMs }`
 * segments. A provider that can't produce reliable per-segment timings may
 * return a single segment spanning the whole clip plus the `text` rollup —
 * the schema allows it, and consumers that don't need timing still work.
 */
export interface TranscriberPort {
    transcribe(input: TranscriptionInput): Promise<TranscriptionResult>;
}
