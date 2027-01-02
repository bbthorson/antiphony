import { describe, it, expect } from 'vitest';
import { legacyProfileSources, readLegacyProfile } from './tenant-provider-config.js';

/**
 * The deprecated variables, read only to translate them into a processing
 * profile (specs/processing-profiles.md § 4.1). Each test passes its own env,
 * so nothing here touches `process.env`.
 */

const VOXPOP = 'did:web:did.voxpop.audio';

describe('readLegacyProfile', () => {
    it('is empty when no variable is set', () => {
        expect(readLegacyProfile({})).toEqual({});
    });

    it('translates per-stage deployment defaults into the default profile', () => {
        expect(readLegacyProfile({ ANTIPHONY_DENOISER: ' RNNoise ', ANTIPHONY_TRANSCRIBER: 'elevenlabs' })).toEqual({
            default: { transcribe: { providers: ['elevenlabs'] }, denoise: { providers: ['rnnoise'] } },
        });
    });

    it('reads a DID tenant written as did=value, the case the old parser could not', () => {
        const profile = readLegacyProfile({
            ANTIPHONY_APP_DENOISERS: `${VOXPOP}=rnnoise`,
            ANTIPHONY_APP_STT_MODELS: `${VOXPOP}=@cf/openai/whisper:v1`,
            ANTIPHONY_APP_ASSESS_SETS: `${VOXPOP}=quality+Relevance`,
        });

        expect(profile.tenants?.[VOXPOP]).toEqual({
            denoise: { providers: ['rnnoise'] },
            // The value keeps its own colon: only the first `=` splits.
            transcribe: { model: '@cf/openai/whisper:v1' },
            assess: { params: { sets: ['quality', 'relevance'] } },
        });
    });

    it('drops an unknown question set, which the profile schema would refuse', () => {
        expect(
            readLegacyProfile({ ANTIPHONY_APP_ASSESS_SETS: `${VOXPOP}=intnet+relevance,did:web:x.example=intnet` }).tenants,
        ).toEqual({ [VOXPOP]: { assess: { params: { sets: ['relevance'] } } } });
    });

    it('drops keys that are not DIDs, which match no tenant', () => {
        // `voxpop` is the pre-#279 slug; `did:web:…:rnnoise` without `=` splits
        // on its first colon, giving the key `did`. Neither is a tenant.
        expect(
            readLegacyProfile({ ANTIPHONY_APP_DENOISERS: `voxpop:rnnoise,${VOXPOP}:rnnoise` }),
        ).toEqual({});
    });

    it('drops a malformed entry without losing the rest of the variable', () => {
        const profile = readLegacyProfile({
            ANTIPHONY_APP_TRANSCRIBERS: `missing-separator, ${VOXPOP}=workers-ai, did:web:x.example=bad name!`,
        });

        expect(profile.tenants).toEqual({ [VOXPOP]: { transcribe: { providers: ['workers-ai'] } } });
    });
});

describe('legacyProfileSources', () => {
    it('names every replaced variable that is set, and only those', () => {
        expect(
            legacyProfileSources({
                ANTIPHONY_DENOISER: 'rnnoise',
                ANTIPHONY_APP_ASSESS_SETS: `${VOXPOP}=quality`,
                ANTIPHONY_APP_TRIMMERS: '  ',
                ANTIPHONY_PROCESSING_PROFILES: '{}',
            }),
        ).toEqual(['ANTIPHONY_DENOISER', 'ANTIPHONY_APP_ASSESS_SETS']);
    });
});
