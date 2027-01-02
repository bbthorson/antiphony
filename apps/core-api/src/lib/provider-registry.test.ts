import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { forClass, selectAssessor, selectDenoiser, selectTranscriber, stageClasses } from './provider-registry.js';
import type { ChainCandidate } from './provider-chain.js';
import { setWorkersAiForTest } from '../adapters/outbound/workers-ai/binding.js';
import { NoEligibleProviderError } from '@antiphony/core/ports/provider-errors';

/**
 * End-to-end check on the one thing the two unit suites cannot see between
 * them: that a tenant's pinned model actually reaches the provider request.
 *
 * `audio-processing.test.ts` proves the registry picks the right ENTRY per
 * tenant; `elevenlabs/transcriber.test.ts` proves a bound model reaches
 * `model_id`. Neither proves the binding is wired between them, which is the
 * whole feature — so this stubs fetch and reads the outgoing form.
 */

const ENV = [
    'ELEVENLABS_API_KEY',
    'ELEVENLABS_STT_MODEL',
    'ANTIPHONY_TRANSCRIBER',
    'ANTIPHONY_APP_TRANSCRIBERS',
    'ANTIPHONY_APP_STT_MODELS',
    'ANTIPHONY_PROCESSING_PROFILES',
] as const;
const saved: Record<string, string | undefined> = {};

const fetchMock = vi.fn();

beforeEach(() => {
    for (const key of ENV) {
        saved[key] = process.env[key];
        delete process.env[key];
    }
    process.env.ELEVENLABS_API_KEY = 'test-key';
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
        async () =>
            new Response(JSON.stringify({ language_code: 'eng', text: 'hi.', words: [] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            }),
    );
});

afterEach(() => {
    for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
    }
    vi.unstubAllGlobals();
});

const ACME = 'did:web:acme.example';
const BROKEN = 'did:web:broken.example';

/** Set the processing profile, the way a deployment does. */
function useProfile(profile: object): void {
    process.env.ANTIPHONY_PROCESSING_PROFILES = JSON.stringify(profile);
}

const ACME_SCRIBE_V1 = { tenants: { [ACME]: { transcribe: { model: 'scribe_v1' } } } };

const modelSent = () => (fetchMock.mock.calls[0]![1].body as FormData).get('model_id');

async function transcribeAs(originAppId?: string) {
    const transcriber = selectTranscriber(originAppId);
    expect(transcriber).toBeDefined();
    await transcriber!.transcribe({ bytes: new Uint8Array([1]), mimeType: 'audio/wav' });
}

describe('per-tenant model binding', () => {
    it('sends the tenant pinned model', async () => {
        useProfile(ACME_SCRIBE_V1);
        await transcribeAs(ACME);
        expect(modelSent()).toBe('scribe_v1');
    });

    it('sends the deployment model for a tenant with no pin', async () => {
        process.env.ELEVENLABS_STT_MODEL = 'scribe_v2';
        useProfile(ACME_SCRIBE_V1);
        await transcribeAs('vox-pop');
        expect(modelSent()).toBe('scribe_v2');
    });

    it('lets a tenant pin beat the deployment model', async () => {
        process.env.ELEVENLABS_STT_MODEL = 'scribe_v2';
        useProfile(ACME_SCRIBE_V1);
        await transcribeAs(ACME);
        expect(modelSent()).toBe('scribe_v1');
    });

    it('ignores tenant models entirely when no tenant is named', async () => {
        // `resolveProviders()` with no app id is the deployment-wide wiring; a
        // tenant pin must not leak into it.
        process.env.ELEVENLABS_STT_MODEL = 'scribe_v2';
        useProfile(ACME_SCRIBE_V1);
        await transcribeAs();
        expect(modelSent()).toBe('scribe_v2');
    });

    it('does not carry one tenant model over to the next resolution', async () => {
        // The factory closes over the model, so a leaked instance would serve
        // the wrong tenant. Resolution is per call precisely to prevent that.
        //
        // The deployment model is set to a value that is neither the pin nor
        // the adapter default, so the second assertion can only pass by
        // resolving afresh for `vox-pop` — not by coincidentally matching
        // whatever `scribe_v2` happens to mean.
        process.env.ELEVENLABS_STT_MODEL = 'deployment-model';
        useProfile(ACME_SCRIBE_V1);
        await transcribeAs(ACME);
        expect(modelSent()).toBe('scribe_v1');

        fetchMock.mockClear();
        await transcribeAs('vox-pop');
        expect(modelSent()).toBe('deployment-model');
    });

    it('runs the stage on the provider default when the provider has no model', async () => {
        // `stub` does not accept a model. The pin is reported, not obeyed, and
        // crucially the stage still runs — an ignorable model is not a reason
        // to deny a tenant transcription.
        useProfile({ tenants: { [ACME]: { transcribe: { providers: ['stub'], model: 'scribe_v1' } } } });
        const transcriber = selectTranscriber(ACME);
        expect(transcriber).toBeDefined();
        const result = await transcriber!.transcribe({ bytes: new Uint8Array([1]), mimeType: 'audio/wav' });
        expect(result.model).toBe('stub');
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('workers-ai transcriber selection', () => {
    const whisper = () => ({ run: vi.fn().mockResolvedValue({ text: 'from whisper' }) });

    afterEach(() => setWorkersAiForTest(undefined));

    it('is preferred by the default scan when the AI binding is bound', async () => {
        const ai = whisper();
        setWorkersAiForTest(ai);
        const result = await selectTranscriber()!.transcribe({ bytes: new Uint8Array([1]), mimeType: 'audio/wav' });
        expect(result.model).toBe('@cf/openai/whisper-large-v3-turbo');
        expect(ai.run).toHaveBeenCalledOnce();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('yields to ElevenLabs when ANTIPHONY_TRANSCRIBER names it', async () => {
        const ai = whisper();
        setWorkersAiForTest(ai);
        process.env.ANTIPHONY_TRANSCRIBER = 'elevenlabs';
        await transcribeAs();
        expect(ai.run).not.toHaveBeenCalled();
        expect(modelSent()).toBe('scribe_v2');
    });

    it('carries a tenant pinned model to Whisper', async () => {
        const ai = whisper();
        setWorkersAiForTest(ai);
        useProfile({ tenants: { [ACME]: { transcribe: { model: '@cf/openai/whisper' } } } });
        const result = await selectTranscriber(ACME)!.transcribe({ bytes: new Uint8Array([1]), mimeType: 'audio/wav' });
        expect(result.model).toBe('@cf/openai/whisper');
    });

    it('disables the stage when workers-ai is requested but not bound', () => {
        process.env.ANTIPHONY_TRANSCRIBER = 'workers-ai';
        expect(selectTranscriber()).toBeUndefined();
    });
});

describe('assessor selection', () => {
    afterEach(() => {
        delete process.env.ANTIPHONY_ASSESSOR;
        delete process.env.ANTIPHONY_APP_ASSESSORS;
        delete process.env.ANTIPHONY_APP_ASSESS_MODELS;
        delete process.env.ANTIPHONY_PROCESSING_PROFILES;
        setWorkersAiForTest(undefined);
    });

    it('is unavailable by default when AI binding is absent (stub is explicit-only)', () => {
        expect(selectAssessor()).toBeUndefined();
    });

    it('selects workers-ai when AI binding is present and honors per-tenant model pin', async () => {
        const ai = {
            run: vi.fn().mockResolvedValue({
                answers: { 'quality.speech': { type: 'noul', noul: 0.9 } },
            }),
        };
        setWorkersAiForTest(ai);
        useProfile({ tenants: { [ACME]: { assess: { model: '@cf/cloudflare/clef' } } } });

        const assessor = selectAssessor(ACME);
        expect(assessor).toBeDefined();
        const res = await assessor!.assess({
            text: 'hello',
            questions: [{ id: 'quality.speech', prompt: 'speech?', kind: 'boolean' }],
        });
        expect(res.model).toBe('@cf/cloudflare/clef');
        expect(ai.run).toHaveBeenCalledWith('@cf/cloudflare/clef', expect.any(Object));
    });

    it('supports explicit per-tenant stub pin and disables on unknown provider', async () => {
        useProfile({
            tenants: {
                [ACME]: { assess: { providers: ['stub'] } },
                [BROKEN]: { assess: { providers: ['does-not-exist'] } },
            },
        });

        const acme = selectAssessor(ACME);
        expect(acme).toBeDefined();
        const res = await acme!.assess({
            text: 'hello',
            questions: [{ id: 'quality.speech', prompt: 'speech?', kind: 'boolean' }],
        });
        expect(res.model).toBe('stub');
        expect(res.answers['quality.speech']!.distribution).toEqual({ true: 0.5, false: 0.5 });

        expect(selectAssessor(BROKEN)).toBeUndefined();
    });
});

describe('denoiser selection', () => {
    const DENOISE_ENV = ['ANTIPHONY_DENOISER', 'ANTIPHONY_RENDITION_SERVICE_URL', 'SYSTEM_AUTH_TOKEN'] as const;
    const before: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const key of DENOISE_ENV) before[key] = process.env[key];
        process.env.ANTIPHONY_RENDITION_SERVICE_URL = 'https://rendition.test';
        process.env.SYSTEM_AUTH_TOKEN = 'sys-tok';
        fetchMock.mockImplementation(
            async () =>
                new Response(new Uint8Array([9, 9]), {
                    status: 200,
                    headers: { 'content-type': 'audio/webm', 'x-model': 'rnnoise/lq' },
                }),
        );
    });

    afterEach(() => {
        for (const key of DENOISE_ENV) {
            if (before[key] === undefined) delete process.env[key];
            else process.env[key] = before[key];
        }
    });

    const denoise = () => selectDenoiser()!.denoise({ bytes: new Uint8Array([1]), mimeType: 'audio/webm' });

    it('keeps ElevenLabs first when its key is set, so existing deployments do not change', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(new Uint8Array([7]), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
        );

        const result = await denoise();

        expect(fetchMock.mock.calls[0]![0]).toBe('https://api.elevenlabs.io/v1/audio-isolation');
        expect(result.model).toBe('elevenlabs/audio-isolation');
    });

    it('skips a too-short clip, with no call, when ElevenLabs is the only denoiser', async () => {
        delete process.env.ANTIPHONY_RENDITION_SERVICE_URL;

        await expect(
            selectDenoiser()!.denoise({ bytes: new Uint8Array([1]), mimeType: 'audio/webm', durationMs: 1_100 }),
        ).rejects.toBeInstanceOf(NoEligibleProviderError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('lets a pin keep its single provider: a too-short clip is skipped, not sent to RNNoise', async () => {
        process.env.ANTIPHONY_DENOISER = 'elevenlabs';

        await expect(
            selectDenoiser()!.denoise({ bytes: new Uint8Array([1]), mimeType: 'audio/webm', durationMs: 1_100 }),
        ).rejects.toBeInstanceOf(NoEligibleProviderError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends a clip known to be under the Voice Isolation minimum to RNNoise without calling ElevenLabs', async () => {
        const result = await selectDenoiser()!.denoise({
            bytes: new Uint8Array([1]),
            mimeType: 'audio/webm',
            durationMs: 1_100,
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]![0]).toBe('https://rendition.test/denoise');
        expect(result.model).toBe('rnnoise/lq');
    });

    it('falls back to RNNoise when ElevenLabs rejects a clip of unknown duration as too short', async () => {
        // The production failure: a 1.1 s phone reply with no recorded duration.
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    detail: {
                        type: 'validation_error',
                        code: 'audio_too_short',
                        message: 'Audio duration is 1.1 seconds, which is below the minimum of 4.6 seconds.',
                        status: 'invalid_audio_duration',
                    },
                }),
                { status: 400 },
            ),
        );

        const result = await denoise();

        expect(fetchMock.mock.calls[0]![0]).toBe('https://api.elevenlabs.io/v1/audio-isolation');
        expect(fetchMock.mock.calls[1]![0]).toBe('https://rendition.test/denoise');
        expect(result.model).toBe('rnnoise/lq');
    });

    it('still fails the stage on any other ElevenLabs error', async () => {
        fetchMock.mockResolvedValueOnce(new Response('{"detail":"quota_exceeded"}', { status: 401 }));

        await expect(denoise()).rejects.toThrow(/\(401\)/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('falls to RNNoise on the transcode backend when there is no ElevenLabs key', async () => {
        delete process.env.ELEVENLABS_API_KEY;

        const result = await denoise();

        expect(fetchMock.mock.calls[0]![0]).toBe('https://rendition.test/denoise');
        expect(result).toEqual({ bytes: new Uint8Array([9, 9]), mimeType: 'audio/webm', model: 'rnnoise/lq' });
    });

    it('is chosen by ANTIPHONY_DENOISER=rnnoise even with an ElevenLabs key', async () => {
        process.env.ANTIPHONY_DENOISER = 'rnnoise';

        await denoise();

        expect(fetchMock.mock.calls[0]![0]).toBe('https://rendition.test/denoise');
    });

    it('leaves the stage unavailable with no key and no transcode backend', () => {
        delete process.env.ELEVENLABS_API_KEY;
        delete process.env.ANTIPHONY_RENDITION_SERVICE_URL;

        expect(selectDenoiser()).toBeUndefined();
    });

    // specs/processing-classes.md § 3: the request's class reorders or narrows
    // the list; it never adds to it.
    describe('with a processing class', () => {
        const clip = { bytes: new Uint8Array([1]), mimeType: 'audio/webm' };

        it('runs RNNoise for standard even where ElevenLabs is first', async () => {
            const result = await selectDenoiser()!.denoise({ ...clip, processingClass: 'standard' });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(fetchMock.mock.calls[0]![0]).toBe('https://rendition.test/denoise');
            expect(result.model).toBe('rnnoise/lq');
        });

        it('never runs a premium provider for standard: no standard one means skipped, with no call', async () => {
            delete process.env.ANTIPHONY_RENDITION_SERVICE_URL;

            await expect(selectDenoiser()!.denoise({ ...clip, processingClass: 'standard' })).rejects.toBeInstanceOf(
                NoEligibleProviderError,
            );
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('tries the premium provider first for premium, even when the profile lists RNNoise first', async () => {
            useProfile({ default: { denoise: { providers: ['rnnoise', 'elevenlabs'] } } });
            fetchMock.mockResolvedValueOnce(
                new Response(new Uint8Array([7]), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
            );

            const result = await selectDenoiser()!.denoise({ ...clip, processingClass: 'premium' });

            expect(fetchMock.mock.calls[0]![0]).toBe('https://api.elevenlabs.io/v1/audio-isolation');
            expect(result.model).toBe('elevenlabs/audio-isolation');
        });

        it('lets a premium request fall through to RNNoise for a clip ElevenLabs cannot take', async () => {
            const result = await selectDenoiser()!.denoise({ ...clip, durationMs: 1_100, processingClass: 'premium' });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(result.model).toBe('rnnoise/lq');
        });

        it('leaves the configured order alone with no class', async () => {
            useProfile({ default: { denoise: { providers: ['rnnoise', 'elevenlabs'] } } });

            await denoise();

            expect(fetchMock.mock.calls[0]![0]).toBe('https://rendition.test/denoise');
        });
    });

    describe('stageClasses', () => {
        it('reports both classes, premium first, where both denoisers are configured', () => {
            expect(stageClasses('denoise')).toEqual(['premium', 'standard']);
        });

        it('reports only what the tenant list holds', () => {
            useProfile({ tenants: { [ACME]: { denoise: { providers: ['rnnoise'] } } } });

            expect(stageClasses('denoise', ACME)).toEqual(['standard']);
            expect(stageClasses('denoise')).toEqual(['premium', 'standard']);
        });

        it('reports standard alone without an ElevenLabs key, and for stages with no premium provider', () => {
            delete process.env.ELEVENLABS_API_KEY;

            expect(stageClasses('denoise')).toEqual(['standard']);
            expect(stageClasses('trim')).toEqual(['standard']);
        });

        it('reports nothing for a stage the deployment cannot run', () => {
            delete process.env.ELEVENLABS_API_KEY;
            delete process.env.ANTIPHONY_RENDITION_SERVICE_URL;

            expect(stageClasses('denoise')).toEqual([]);
        });
    });
});

describe('forClass', () => {
    const candidate = (name: string, processingClass: 'standard' | 'premium'): ChainCandidate<string> => ({
        name,
        manifest: { class: processingClass, requires: {} },
        port: name,
    });
    const list = [candidate('a', 'standard'), candidate('b', 'premium'), candidate('c', 'standard'), candidate('d', 'premium')];
    const names = (candidates: readonly ChainCandidate<string>[]) => candidates.map((c) => c.name);

    it('keeps the list as configured with no class', () => {
        expect(names(forClass(list, undefined))).toEqual(['a', 'b', 'c', 'd']);
    });

    it('keeps only standard providers, in order, for standard', () => {
        expect(names(forClass(list, 'standard'))).toEqual(['a', 'c']);
    });

    it('moves premium providers to the front, each group in order, for premium', () => {
        expect(names(forClass(list, 'premium'))).toEqual(['b', 'd', 'a', 'c']);
    });
});
