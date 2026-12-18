import type { DenoiserPort, DenoiseInput, DenoiseResult } from '@antiphony/core/ports/audio-denoiser';
import { audioFile, ElevenLabsError, postForm } from './client.js';

/**
 * ElevenLabs Voice Isolator denoiser — the reference deployment's `DenoiserPort`.
 *
 * **The endpoint TRANSCODES.** Whatever container goes in, MP3 (`audio/mpeg`)
 * comes out — verified live: a WAV upload returned `content-type: audio/mpeg`
 * with ID3 magic bytes. The published docs describe the response as an empty
 * JSON object, which is simply wrong, so this adapter is written against
 * observed behavior.
 *
 * That is why the result's `mimeType` is read from the RESPONSE and never
 * echoed from the input. Echoing it (as the stub does, correctly, since the
 * stub is a pass-through) would store MP3 bytes labelled `audio/webm`. The
 * blob is content-addressed and served to browsers by signed URL with its
 * stored content type, so the failure would surface as silently broken
 * playback — no exception, no failed stage, nothing in the logs.
 */

/** What the API has been observed to return, used only if the header is absent. */
const FALLBACK_MIME = 'audio/mpeg';

/**
 * Provenance for the cleaned variant, reported on `DenoiseResult.model`.
 *
 * A FIXED string, not an env-configurable model: `/audio-isolation` accepts no
 * `model_id` today, so there is nothing to select between and a knob would
 * imply a choice that does not exist. What this identifies is the provider and
 * capability that produced a given variant — enough to tell pre- and
 * post-switch artifacts apart, which is the whole point of recording it. If the
 * endpoint ever exposes a model parameter, this becomes a `resolveModel()` call
 * against `ELEVENLABS_ISOLATION_MODEL` and nothing else changes.
 */
const ISOLATION_MODEL = 'elevenlabs/audio-isolation';

/** Maximum audio duration for voice isolation (5 minutes = 300,000 ms). */
const MAX_DENOISE_DURATION_MS = 5 * 60 * 1000;

/** Maximum audio file size for voice isolation to avoid OOM in Workers isolate (20 MB). */
const MAX_DENOISE_BYTES = 20 * 1024 * 1024;

/**
 * Minimum audio duration Voice Isolation accepts (4.6 s).
 *
 * Not in the published docs: observed in production, where a 1.1 s phone reply
 * came back `400 audio_too_short` — "below the minimum of 4.6 seconds". Short
 * replies are common on this platform ("yes!", a name, a laugh), so this is an
 * everyday input rather than an edge case.
 */
export const MIN_DENOISE_DURATION_MS = 4_600;

/**
 * The clip is too short for Voice Isolation — a property of the INPUT, not a
 * provider fault, and retrying it can never succeed.
 *
 * A distinct type so the registry can route these clips to a denoiser that has
 * no minimum (RNNoise) instead of settling the stage `failed`.
 */
export class AudioTooShortForDenoiseError extends Error {
    constructor(readonly durationMs: number | undefined) {
        super(
            durationMs === undefined
                ? `Audio is shorter than the Voice Isolation minimum (${MIN_DENOISE_DURATION_MS / 1000}s)`
                : `Audio duration (${(durationMs / 1000).toFixed(1)}s) is below the Voice Isolation minimum (${MIN_DENOISE_DURATION_MS / 1000}s)`,
        );
        this.name = 'AudioTooShortForDenoiseError';
    }
}

/** ElevenLabs' own rejection of a short clip, for inputs whose duration we did not know. */
function isAudioTooShortRejection(err: unknown): boolean {
    return err instanceof ElevenLabsError && err.status === 400 && err.body.includes('"audio_too_short"');
}

export const elevenLabsDenoiser: DenoiserPort = {
    async denoise(input: DenoiseInput): Promise<DenoiseResult> {
        if (input.durationMs !== undefined && input.durationMs > MAX_DENOISE_DURATION_MS) {
            throw new Error(
                `Audio duration (${Math.round(input.durationMs / 1000)}s) exceeds Voice Isolation limit (${MAX_DENOISE_DURATION_MS / 1000}s)`,
            );
        }
        // Checked before the call so a known-short clip costs no request. The
        // duration is the client-reported `embed.durationMs` and can be absent,
        // which is why the provider's own rejection is mapped below as well.
        if (input.durationMs !== undefined && input.durationMs < MIN_DENOISE_DURATION_MS) {
            throw new AudioTooShortForDenoiseError(input.durationMs);
        }
        if (input.bytes.length > MAX_DENOISE_BYTES) {
            throw new Error(
                `Audio size (${input.bytes.length} bytes) exceeds Voice Isolation limit (${MAX_DENOISE_BYTES} bytes)`,
            );
        }

        const form = new FormData();
        // Note the field name: `audio` here, vs `file` for speech-to-text.
        form.append('audio', audioFile(input.bytes, input.mimeType));

        let res: Response;
        try {
            res = await postForm('/audio-isolation', form);
        } catch (err) {
            if (isAudioTooShortRejection(err)) throw new AudioTooShortForDenoiseError(input.durationMs);
            throw err;
        }

        // Strip any `; codecs=…` / charset parameter: this value is stored as
        // the blob's content type and handed to browsers verbatim.
        const contentType = res.headers.get('content-type')?.split(';')[0]?.trim();
        const bytes = new Uint8Array(await res.arrayBuffer());

        if (bytes.length === 0) {
            // A 200 with no body would otherwise be content-addressed and
            // stored as a valid-looking empty blob, replacing playable audio
            // with silence. Fail the stage instead.
            throw new Error('ElevenLabs /audio-isolation returned an empty body');
        }

        return {
            bytes,
            mimeType: contentType && contentType !== 'application/json' ? contentType : FALLBACK_MIME,
            model: ISOLATION_MODEL,
        };
    },
};
