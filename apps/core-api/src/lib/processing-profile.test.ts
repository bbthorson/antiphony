import { describe, it, expect, vi } from 'vitest';
import {
    assertProcessingProfileConfig,
    parseProcessingProfiles,
    PROFILE_VAR,
    resolveStage,
} from './processing-profile.js';

/**
 * The processing profile (specs/processing-profiles.md § 2.2, phase 2): one
 * JSON value keyed by DID, validated at startup, with tenant fields laid over
 * the default's one by one.
 */

const VOXPOP = 'did:web:did.voxpop.audio';

describe('parseProcessingProfiles', () => {
    it('accepts a profile with a default and DID-keyed tenants', () => {
        const profiles = parseProcessingProfiles(
            JSON.stringify({
                default: { denoise: { providers: ['elevenlabs', 'rnnoise'] } },
                tenants: { [VOXPOP]: { assess: { params: { sets: ['quality', 'relevance'] } } } },
            }),
        );

        expect(profiles.default?.denoise?.providers).toEqual(['elevenlabs', 'rnnoise']);
        expect(profiles.tenants?.[VOXPOP]?.assess?.params?.sets).toEqual(['quality', 'relevance']);
    });

    it('normalises provider names to lowercase', () => {
        const profiles = parseProcessingProfiles(JSON.stringify({ default: { trim: { providers: [' Service '] } } }));
        expect(profiles.default?.trim?.providers).toEqual(['service']);
    });

    it.each([
        ['not JSON', '{', /not valid JSON/],
        ['a slug tenant key', JSON.stringify({ tenants: { voxpop: {} } }), /tenant keys are DIDs/],
        ['an unknown stage', JSON.stringify({ default: { transcode: {} } }), /invalid/],
        ['a model on a stage with no models', JSON.stringify({ default: { denoise: { model: 'x' } } }), /invalid/],
        ['an empty provider list', JSON.stringify({ default: { trim: { providers: [] } } }), /invalid/],
        ['a bad provider name', JSON.stringify({ default: { trim: { providers: ['two words'] } } }), /lowercase letters/],
    ])('refuses %s', (_label, raw, message) => {
        expect(() => parseProcessingProfiles(raw)).toThrow(message);
    });
});

describe('assertProcessingProfileConfig', () => {
    it('passes when the profile is unset, or set and valid on its own', () => {
        expect(() => assertProcessingProfileConfig({})).not.toThrow();
        expect(() => assertProcessingProfileConfig({ [PROFILE_VAR]: '{}' })).not.toThrow();
    });

    it('stops the deployment when the profile is invalid', () => {
        expect(() => assertProcessingProfileConfig({ [PROFILE_VAR]: '{"tenants":{"voxpop":{}}}' })).toThrow(
            /tenant keys are DIDs/,
        );
    });

    it('stops the deployment when the profile is set next to a variable it replaces', () => {
        expect(() =>
            assertProcessingProfileConfig({ [PROFILE_VAR]: '{}', ANTIPHONY_DENOISER: 'rnnoise' }),
        ).toThrow(/ANTIPHONY_DENOISER/);
    });
});

describe('resolveStage', () => {
    const useProfile = (profile: object) => vi.stubEnv(PROFILE_VAR, JSON.stringify(profile));

    it("lays a tenant's fields over the default's, one by one", () => {
        useProfile({
            default: { transcribe: { providers: ['workers-ai', 'elevenlabs'], model: 'default-model' } },
            tenants: { [VOXPOP]: { transcribe: { model: 'tenant-model' } } },
        });

        // The tenant set only a model, so it keeps the default's providers.
        expect(resolveStage('transcribe', VOXPOP)).toEqual({
            providers: ['workers-ai', 'elevenlabs'],
            model: 'tenant-model',
            source: `${PROFILE_VAR}.default.transcribe`,
        });
    });

    it("replaces the default's list with the tenant's, never appends", () => {
        useProfile({
            default: { denoise: { providers: ['elevenlabs', 'rnnoise'] } },
            tenants: { [VOXPOP]: { denoise: { providers: ['rnnoise'] } } },
        });

        expect(resolveStage('denoise', VOXPOP)).toEqual({
            providers: ['rnnoise'],
            source: `${PROFILE_VAR}.tenants["${VOXPOP}"].denoise`,
        });
    });

    it('gives other tenants, and no tenant, the default', () => {
        useProfile({
            default: { denoise: { providers: ['elevenlabs'] } },
            tenants: { [VOXPOP]: { denoise: { providers: ['rnnoise'] } } },
        });

        expect(resolveStage('denoise', 'did:web:other.example').providers).toEqual(['elevenlabs']);
        expect(resolveStage('denoise').providers).toEqual(['elevenlabs']);
    });

    it('has no list when neither the tenant nor the default names one, so the registry scans', () => {
        useProfile({});
        expect(resolveStage('waveform', VOXPOP)).toEqual({ source: `${PROFILE_VAR}.default.waveform` });
    });

    it('reads assess question sets from the profile', () => {
        useProfile({ tenants: { [VOXPOP]: { assess: { params: { sets: ['quality', 'relevance'] } } } } });
        expect(resolveStage('assess', VOXPOP).sets).toEqual(['quality', 'relevance']);
    });

    it('reads transcribe vocabulary, the tenant list replacing the default one', () => {
        useProfile({
            default: { transcribe: { params: { vocabulary: ['Antiphony'] } } },
            tenants: { [VOXPOP]: { transcribe: { params: { vocabulary: ['The Vergecast', 'Decoder'] } } } },
        });
        expect(resolveStage('transcribe', VOXPOP).vocabulary).toEqual(['The Vergecast', 'Decoder']);
        expect(resolveStage('transcribe', 'did:web:other.example').vocabulary).toEqual(['Antiphony']);
        expect(resolveStage('assess', VOXPOP)).not.toHaveProperty('vocabulary');
    });

    it('refuses a vocabulary term longer than a hint may be', () => {
        expect(() =>
            parseProcessingProfiles(
                JSON.stringify({ default: { transcribe: { params: { vocabulary: ['x'.repeat(65)] } } } }),
            ),
        ).toThrow(/default\.transcribe\.params\.vocabulary\.0/);
    });

    it('falls back to the deprecated variables when the profile is unset', () => {
        vi.stubEnv(PROFILE_VAR, '');
        vi.stubEnv('ANTIPHONY_DENOISER', 'rnnoise');
        expect(resolveStage('denoise').providers).toEqual(['rnnoise']);
    });
});
