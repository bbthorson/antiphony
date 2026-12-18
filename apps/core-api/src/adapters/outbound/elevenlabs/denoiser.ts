import type { DenoiserPort, DenoiseInput, DenoiseResult } from '@antiphony/core/ports/audio-denoiser';
import { ProviderInputRejectedError } from '@antiphony/core/ports/provider-errors';
import { ineligibility, type ProviderRequirements } from '../../../lib/provider-chain.js';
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

/**
 * What Voice Isolation accepts: the provider manifest's requirements
 * (specs/processing-profiles.md § 2.1). Selection reads these to skip this
 * provider for a clip that does not fit, and the adapter enforces the same
 * object below as a backstop, so the two cannot drift.
 *
 *   - **Minimum 4.6 s.** Not in the published docs: observed in production,
 *     where a 1.1 s phone reply came back `400 audio_too_short`, "below the
 *     minimum of 4.6 seconds". Short replies are common on this platform.
 *   - **Maximum 5 minutes**, the endpoint's documented limit.
 *   - **Maximum 20 MB**, ours, not the vendor's: the bytes and the response
 *     are both held in a 128 MB Worker isolate.
 */
export const ELEVENLABS_ISOLATION_REQUIRES = {
    minDurationMs: 4_600,
    maxDurationMs: 5 * 60 * 1000,
    maxBytes: 20 * 1024 * 1024,
} as const satisfies ProviderRequirements;

/** The registry name this adapter answers to, carried on its refusals. */
const PROVIDER = 'elevenlabs';

/** ElevenLabs' own rejection of a short clip, for inputs whose duration we did not know. */
function isAudioTooShortRejection(err: unknown): boolean {
    return err instanceof ElevenLabsError && err.status === 400 && err.body.includes('"audio_too_short"');
}

export const elevenLabsDenoiser: DenoiserPort = {
    async denoise(input: DenoiseInput): Promise<DenoiseResult> {
        // Checked before the call so a clip known not to fit costs no request.
        // Refusals are `ProviderInputRejectedError`: a property of the clip, so
        // the next provider in the stage's list may still take it.
        const why = ineligibility(ELEVENLABS_ISOLATION_REQUIRES, {
            durationMs: input.durationMs,
            bytes: input.bytes.length,
        });
        if (why) throw new ProviderInputRejectedError(PROVIDER, why);

        const form = new FormData();
        // Note the field name: `audio` here, vs `file` for speech-to-text.
        form.append('audio', audioFile(input.bytes, input.mimeType));

        let res: Response;
        try {
            res = await postForm('/audio-isolation', form);
        } catch (err) {
            // The duration is client-reported and can be absent, so the check
            // above cannot catch every short clip; the API's own refusal is
            // mapped to the same error.
            if (isAudioTooShortRejection(err)) {
                throw new ProviderInputRejectedError(PROVIDER, 'audio is under the 4.6s minimum');
            }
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
