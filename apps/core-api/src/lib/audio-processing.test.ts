import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { ServiceError } from 'shared/errors';
import {
    deploymentClassesServed,
    resolveInitialProcessing,
    hasPendingStage,
    processingCapabilities,
} from './audio-processing.js';

/**
 * Unit tests for the processing composition seam — the pure capability
 * resolution + initial-state logic (no I/O). Env-driven, so each test sets
 * the flags it needs explicitly.
 *
 * `ELEVENLABS_API_KEY` is cleared around every test, not just after: a real
 * key in the developer's shell would otherwise make capabilities report
 * `transcribe: true` and flip these assertions depending on whose machine
 * they run on. Provider selection is env-driven, so env is test state.
 */

/** A tenant with no per-tenant overrides — resolves the deployment default. */
const TENANT = 'vox-pop';

const PROVIDER_ENV = [
    'ANTIPHONY_PROCESSING_STUB',
    'ELEVENLABS_API_KEY',
    // `trim` and `waveform` are available when a TRANSCODE BACKEND is
    // configured, not when a local binary happens to exist. Both stages now go
    // over HTTP to apps/audio-rendition — a Worker cannot spawn ffmpeg — so
    // these two vars are what governs their capability.
    'ANTIPHONY_RENDITION_SERVICE_URL',
    'SYSTEM_AUTH_TOKEN',
    'ANTIPHONY_TRANSCRIBER',
    'ANTIPHONY_DENOISER',
    'ANTIPHONY_TRIMMER',
    'ANTIPHONY_WAVEFORM',
    'ANTIPHONY_APP_TRANSCRIBERS',
    'ANTIPHONY_PROCESSING_PROFILES',
    'ANTIPHONY_APP_DENOISERS',
    'ANTIPHONY_APP_TRIMMERS',
    'ANTIPHONY_APP_WAVEFORMS',
    'ANTIPHONY_APP_STT_MODELS',
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
    for (const key of PROVIDER_ENV) {
        saved[key] = process.env[key];
        delete process.env[key];
    }
});

afterEach(() => {
    for (const key of PROVIDER_ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
    }
});

describe('processingCapabilities', () => {
    it('reports the ffmpeg stages, RNNoise denoise included, with a transcode backend and no API key', () => {
        // Trim and waveform need no PROVIDER key — they need a transcode
        // backend. Trim is what makes a variant change possible with no
        // transcriber present, the condition the recompute filter handles;
        // waveform is what it recomputes. Denoise is here too since RNNoise
        // runs on the same backend: no vendor key needed.
        process.env.ANTIPHONY_RENDITION_SERVICE_URL = 'https://rendition.test';
        process.env.SYSTEM_AUTH_TOKEN = 'sys-tok-abc';

        expect(processingCapabilities()).toEqual({
            transcribe: false,
            denoise: true,
            trim: true,
            waveform: true,
            assess: false,
        });
    });

    it('reports both ffmpeg stages UNAVAILABLE with no transcode backend', () => {
        // The honest state, and the one a Worker with no backend configured is
        // in: `resolveInitialProcessing` settles both `skipped` rather than
        // leaving them `pending` for work nothing will perform.
        expect(processingCapabilities()).toEqual({
            transcribe: false,
            denoise: false,
            trim: false,
            waveform: false,
            assess: false,
        });
    });

    it('ignores ANTIPHONY_PROCESSING_STUB in production', () => {
        const oldNodeEnv = process.env.NODE_ENV;
        try {
            process.env.NODE_ENV = 'production';
            process.env.ANTIPHONY_PROCESSING_STUB = 'true';
            expect(processingCapabilities()).toEqual({
                transcribe: false,
                denoise: false,
                trim: false,
                waveform: false,
                assess: false,
            });
        } finally {
            process.env.NODE_ENV = oldNodeEnv;
        }
    });

    it('reports them unavailable on a PARTIAL backend config', () => {
        // A URL with no token is a stage that would 401 on every post. Half a
        // config must not advertise a capability.
        process.env.ANTIPHONY_RENDITION_SERVICE_URL = 'https://rendition.test';

        expect(processingCapabilities()).toMatchObject({ trim: false, waveform: false });
    });

    it('reports every stage available when the stubs are wired', () => {
        process.env.ANTIPHONY_PROCESSING_STUB = 'true';
        expect(processingCapabilities()).toEqual({
            transcribe: true,
            denoise: true,
            trim: true,
            waveform: true,
            assess: true,
        });
    });

    it('reproduces the pre-registry wiring when no stage names a provider', () => {
        // The regression gate for per-stage selection: no deployment sets the
        // new vars, so all of them must resolve exactly as the old single
        // `if (elevenLabsApiKey())` branch did.
        process.env.ELEVENLABS_API_KEY = 'test-key';
        process.env.ANTIPHONY_RENDITION_SERVICE_URL = 'https://rendition.test';
        process.env.SYSTEM_AUTH_TOKEN = 'sys-tok-abc';
        expect(processingCapabilities()).toEqual({
            transcribe: true,
            denoise: true,
            trim: true,
            waveform: true,
            assess: false,
        });
    });
});

describe('per-stage provider selection', () => {
    it('resolves each stage independently', () => {
        // The point of the registry: a real transcriber next to a stub
        // denoiser, which the old all-or-nothing key gate could not express.
        process.env.ELEVENLABS_API_KEY = 'test-key';
        process.env.ANTIPHONY_DENOISER = 'stub';
        process.env.ANTIPHONY_TRANSCRIBER = 'elevenlabs';
        const caps = processingCapabilities();
        expect(caps.transcribe).toBe(true);
        expect(caps.denoise).toBe(true);
    });

    it('never reaches a stub through the default scan', () => {
        // The safety property. A deployment that lost its key must report
        // `transcribe: false` — settling posts `skipped`, which the pipeline
        // handles — and must NOT quietly fall through to the stub, which would
        // save `[stub transcript]` as a real record against real posts.
        expect(processingCapabilities().transcribe).toBe(false);
        expect(processingCapabilities().denoise).toBe(false);
    });

    it('disables a stage whose named provider is not configured', () => {
        // Misconfiguration, not opt-out: the operator named ElevenLabs and has
        // no key. Logged, and the stage is honestly unavailable.
        process.env.ANTIPHONY_TRANSCRIBER = 'elevenlabs';
        expect(processingCapabilities().transcribe).toBe(false);
    });

    it('disables a stage named with an unknown provider rather than falling back', () => {
        // A key IS present, so the default scan would have found ElevenLabs.
        // Falling through would overrule the operator's explicit choice
        // silently — the failure mode this seam already rejects for dispatch.
        process.env.ELEVENLABS_API_KEY = 'test-key';
        process.env.ANTIPHONY_TRANSCRIBER = 'whisper';
        expect(processingCapabilities().transcribe).toBe(false);
    });

    it('matches a provider name case-insensitively', () => {
        process.env.ANTIPHONY_WAVEFORM = 'STUB';
        expect(processingCapabilities().waveform).toBe(true);
    });

    it('lets the wholesale stub flag override every per-stage name', () => {
        // `_STUB` still wins ahead of selection, so a dev shell that names a
        // real provider cannot bill one.
        process.env.ANTIPHONY_PROCESSING_STUB = 'true';
        process.env.ANTIPHONY_TRANSCRIBER = 'elevenlabs';
        process.env.ANTIPHONY_DENOISER = 'whisper';
        expect(processingCapabilities()).toEqual({
            transcribe: true,
            denoise: true,
            trim: true,
            waveform: true,
            assess: true,
        });
    });
});

describe('per-tenant provider selection', () => {
    const ACME = 'did:web:acme.example';
    const useProfile = (profile: object) => {
        process.env.ANTIPHONY_PROCESSING_PROFILES = JSON.stringify(profile);
    };

    it('gives a tenant with its own list a different provider from its neighbours', () => {
        // The point of the tenant layer. No default is set, and no key, so
        // `acme` would otherwise have no transcriber at all.
        useProfile({ tenants: { [ACME]: { transcribe: { providers: ['stub'] } } } });
        expect(processingCapabilities(ACME).transcribe).toBe(true);
        expect(processingCapabilities('did:web:vox-pop.example').transcribe).toBe(false);
    });

    it("lets a tenant's list replace the default's", () => {
        // Narrowest layer wins: the default says elevenlabs (and has a key, so
        // that would resolve), the tenant says stub.
        process.env.ELEVENLABS_API_KEY = 'test-key';
        useProfile({
            default: { transcribe: { providers: ['elevenlabs'] } },
            tenants: { [ACME]: { transcribe: { providers: ['stub'] } } },
        });
        expect(processingCapabilities(ACME).transcribe).toBe(true);
        expect(processingCapabilities('did:web:vox-pop.example').transcribe).toBe(true);
    });

    it('disables the stage for a tenant whose only provider is not configured, without falling back', () => {
        // Dropped from the list, and the list is then empty: honestly
        // unavailable, and NOT fallen back to the default's list, which would
        // silently overrule the tenant's choice.
        useProfile({
            default: { transcribe: { providers: ['stub'] } },
            tenants: { [ACME]: { transcribe: { providers: ['elevenlabs'] } } },
        });
        expect(processingCapabilities(ACME).transcribe).toBe(false);
        // The neighbour is untouched: one tenant's bad list is not an outage.
        expect(processingCapabilities('did:web:vox-pop.example').transcribe).toBe(true);
    });

    it('drops an unconfigured or unknown provider and keeps the rest of the list', () => {
        useProfile({ tenants: { [ACME]: { transcribe: { providers: ['whisper', 'elevenlabs', 'stub'] } } } });
        expect(processingCapabilities(ACME).transcribe).toBe(true);
    });

    it('resolves the deployment wiring when no tenant is named', () => {
        // `resolveProviders()` with no app id skips the tenant layer entirely,
        // so a tenant's list cannot leak into a deployment-wide answer.
        useProfile({ tenants: { [ACME]: { transcribe: { providers: ['stub'] } } } });
        expect(processingCapabilities().transcribe).toBe(false);
    });

    it('still honours a deprecated per-tenant variable written as did=value', () => {
        process.env.ANTIPHONY_APP_TRANSCRIBERS = `${ACME}=stub`;
        expect(processingCapabilities(ACME).transcribe).toBe(true);
    });

    it('ignores a deprecated per-tenant entry keyed by slug, which matches no tenant', () => {
        process.env.ANTIPHONY_APP_TRANSCRIBERS = 'acme:stub';
        expect(processingCapabilities(ACME).transcribe).toBe(false);
    });
});

describe('resolveInitialProcessing', () => {
    it('returns undefined when nothing is requested', () => {
        expect(resolveInitialProcessing(TENANT, undefined)).toBeUndefined();
        expect(resolveInitialProcessing(TENANT, {})).toBeUndefined();
        expect(resolveInitialProcessing(TENANT, { transcribe: false, denoise: false })).toBeUndefined();
    });

    it('marks requested stages pending when the deployment can do them', () => {
        process.env.ANTIPHONY_PROCESSING_STUB = 'true';
        expect(resolveInitialProcessing(TENANT, { transcribe: true, denoise: true })).toEqual({
            transcribe: 'pending',
            denoise: 'pending',
            reprocess: true,
        });
    });

    it('marks requested stages skipped when no provider is configured', () => {
        expect(resolveInitialProcessing(TENANT, { transcribe: true, denoise: true })).toEqual({
            transcribe: 'skipped',
            denoise: 'skipped',
            reprocess: true,
        });
    });

    it('only includes the stages the app actually requested', () => {
        process.env.ANTIPHONY_PROCESSING_STUB = 'true';
        expect(resolveInitialProcessing(TENANT, { transcribe: true })).toEqual({
            transcribe: 'pending',
            reprocess: true,
        });
    });

    it('stores per-post transcribe hints only when the request sends them', () => {
        process.env.ANTIPHONY_PROCESSING_STUB = 'true';
        expect(
            resolveInitialProcessing(TENANT, { transcribe: true, transcribeHints: ['The Vergecast'] })?.transcribeHints,
        ).toEqual(['The Vergecast']);
        // `[]` is kept, so the merge clears earlier hints; absent keeps them.
        expect(resolveInitialProcessing(TENANT, { transcribe: true, transcribeHints: [] })?.transcribeHints).toEqual([]);
        expect(resolveInitialProcessing(TENANT, { transcribe: true })).not.toHaveProperty('transcribeHints');
    });

    it('carries an explicit reprocess opt-out through to the stored state', () => {
        process.env.ANTIPHONY_PROCESSING_STUB = 'true';
        expect(resolveInitialProcessing(TENANT, { denoise: true, reprocess: false })?.reprocess).toBe(false);
    });

    it('writes reprocess on every request, so a later one is not governed by an earlier opt-out', () => {
        // `setProcessing` MERGES onto the stored state. Omitting the default
        // would leave a previous `reprocess: false` in place for a request
        // that never asked to opt out.
        process.env.ANTIPHONY_PROCESSING_STUB = 'true';
        expect(resolveInitialProcessing(TENANT, { denoise: true })?.reprocess).toBe(true);
    });

    describe('processing classes (specs/processing-classes.md)', () => {
        /** ElevenLabs (premium) and RNNoise on the transcode backend (standard). */
        function bothDenoisers(): void {
            process.env.ELEVENLABS_API_KEY = 'test-key';
            process.env.ANTIPHONY_RENDITION_SERVICE_URL = 'https://rendition.test';
            process.env.SYSTEM_AUTH_TOKEN = 'sys-tok';
        }

        function refusal(run: () => unknown): ServiceError {
            try {
                run();
            } catch (err) {
                if (err instanceof ServiceError) return err;
                throw err;
            }
            throw new Error('expected a refusal');
        }

        it('stores the classes only when the request sends them', () => {
            bothDenoisers();
            expect(resolveInitialProcessing(TENANT, { denoise: true, classes: { denoise: 'standard' } })?.classes).toEqual({
                denoise: 'standard',
            });
            expect(resolveInitialProcessing(TENANT, { denoise: true })).not.toHaveProperty('classes');
        });

        it('accepts either class where both are configured', () => {
            bothDenoisers();
            for (const denoise of ['standard', 'premium'] as const) {
                expect(resolveInitialProcessing(TENANT, { denoise: true, classes: { denoise } })?.denoise).toBe('pending');
            }
        });

        it('refuses a class the providers cannot serve, naming what is available', () => {
            bothDenoisers();
            delete process.env.ELEVENLABS_API_KEY;

            const err = refusal(() => resolveInitialProcessing(TENANT, { denoise: true, classes: { denoise: 'premium' } }));

            expect(err.status).toBe(400);
            expect(err.code).toBe('PROCESSING_CLASS_UNAVAILABLE');
            expect(err.details).toEqual({ stage: 'denoise', requested: 'premium', available: ['standard'] });
        });

        it('refuses premium on a stage that has no premium provider at all', () => {
            bothDenoisers();

            expect(refusal(() => resolveInitialProcessing(TENANT, { trim: true, classes: { trim: 'premium' } })).code).toBe(
                'PROCESSING_CLASS_UNAVAILABLE',
            );
        });

        it('checks a class sent for a stage this request does not ask for, since it is stored', () => {
            bothDenoisers();
            delete process.env.ELEVENLABS_API_KEY;

            expect(() =>
                resolveInitialProcessing(TENANT, { trim: true, classes: { denoise: 'premium' } }),
            ).toThrow(ServiceError);
        });

        it('leaves a stage unavailable to the tenant skipped, whatever class was asked for', () => {
            expect(resolveInitialProcessing(TENANT, { denoise: true, classes: { denoise: 'premium' } })?.denoise).toBe(
                'skipped',
            );
        });

        it('offers only standard under the stub override, because stubs are standard', () => {
            process.env.ANTIPHONY_PROCESSING_STUB = 'true';

            expect(resolveInitialProcessing(TENANT, { denoise: true, classes: { denoise: 'standard' } })?.denoise).toBe(
                'pending',
            );
            expect(() => resolveInitialProcessing(TENANT, { denoise: true, classes: { denoise: 'premium' } })).toThrow(
                ServiceError,
            );
        });
    });

    it('does not treat reprocess alone as a request for work', () => {
        // It names no stage, so there is nothing to run.
        expect(resolveInitialProcessing(TENANT, { reprocess: true })).toBeUndefined();
        expect(resolveInitialProcessing(TENANT, { reprocess: false })).toBeUndefined();
    });
});

describe('hasPendingStage', () => {
    it('is true only when some stage is pending', () => {
        expect(hasPendingStage(undefined)).toBe(false);
        expect(hasPendingStage({ transcribe: 'skipped', denoise: 'skipped' })).toBe(false);
        expect(hasPendingStage({ transcribe: 'ready' })).toBe(false);
        expect(hasPendingStage({ transcribe: 'pending' })).toBe(true);
        expect(hasPendingStage({ denoise: 'pending', transcribe: 'skipped' })).toBe(true);
    });
});

describe('deploymentClassesServed', () => {
    it('lists the classes per runnable stage and leaves out the rest', () => {
        process.env.ELEVENLABS_API_KEY = 'test-key';
        process.env.ANTIPHONY_RENDITION_SERVICE_URL = 'https://rendition.test';
        process.env.SYSTEM_AUTH_TOKEN = 'sys-tok';

        const served = deploymentClassesServed();

        expect(served.denoise).toEqual(['premium', 'standard']);
        expect(served.trim).toEqual(['standard']);
        expect(served.waveform).toEqual(['standard']);
        // No AI binding in tests: Scribe is the only transcriber, and nothing assesses.
        expect(served.transcribe).toEqual(['premium']);
        expect(served).not.toHaveProperty('assess');
    });
});
