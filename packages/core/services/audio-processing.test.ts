import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    AudioProcessingService,
    PROCESSING_EXECUTION_CEILING_MS,
    PROCESSING_LEASE_MS,
    stageErrorMessage,
    transcriptionHints,
    type ProcessingProviders,
} from './audio-processing';
const buildPostUri = (appDid: string, postId: string) => `at://${appDid}/dev.antiphony.audio.post/${postId}`;
import type { AudioProcessingDependencies } from '../ports/audio-processing-dependencies';
import type {
    AssessmentEnrichmentRecord,
    AudioPostRecord,
    TranscriptEnrichmentRecord,
} from 'shared/types/audio';
import { QUALITY_SET, RELEVANCE_SET } from '../assess/question-sets';
import type { AssessorPort } from '../ports/assessor';
import { NoEligibleProviderError } from '../ports/provider-errors';
import { BYTE_MUTATING_STAGES, MAX_STAGE_ERROR_LENGTH, type ProcessingState } from 'shared/types/processing';

const AUDIO_CID = 'bafkreioriginal';
const CLEANED_CID = 'bafkreicleaned';

/** Deterministic per-tenant app DID for the fake — stands in for the boot-validated pin. */
const appDidFor = (originAppId: string) => `did:web:${originAppId}.example`;

function makePost(over: Partial<AudioPostRecord> = {}): AudioPostRecord {
    return {
        id: 'p1',
        cid: 'bafyreipost',
        originAppId: 'vox-pop',
        authorId: 'u1',
        kind: 'prompt',
        text: 'hi',
        embed: {
            $type: 'dev.antiphony.embed.audio',
            audio: { $type: 'blob', ref: { $link: AUDIO_CID }, mimeType: 'audio/webm', size: 2048 },
            durationMs: 4200,
        },
        createdAt: new Date('2026-07-03T00:00:00Z'),
        ...over,
    } as AudioPostRecord;
}

/** In-memory deps that records processing-state patches and captures the saved transcript. */
function makeDeps(post: AudioPostRecord | null, over: Partial<AudioProcessingDependencies> = {}) {
    const patches: Array<Partial<Omit<ProcessingState, 'updatedAt'>>> = [];
    const saved: TranscriptEnrichmentRecord[] = [];
    let derivedCounter = 0;
    const deps: AudioProcessingDependencies = {
        getPostById: vi.fn(async () => post),
        getAppDid: vi.fn((originAppId: string) => appDidFor(originAppId)),
        readBlobBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
        writeDerivedBlob: vi.fn(async () => (derivedCounter++ === 0 ? CLEANED_CID : `bafkrei${derivedCounter}`)),
        saveTranscript: vi.fn(async (_originAppId: string, r: TranscriptEnrichmentRecord) => { saved.push(r); }),
        patchProcessingState: vi.fn(async (_app, _id, patch) => { patches.push(patch); }),
        // Uncontended by default, so every existing case exercises the work
        // rather than the declined-claim path. The lease's own behaviour is
        // covered by the `over` overrides in its describe block.
        claimProcessingLease: vi.fn(async () => true),
        releaseProcessingLease: vi.fn(async () => undefined),
        newTranscriptId: vi.fn(() => 't1'),
        now: vi.fn(() => new Date('2026-07-03T00:00:00Z')),
        ...over,
    };
    return { deps, patches, saved };
}

const stubTranscript = {
    transcript: { segments: [{ startMs: 0, endMs: 4200, text: 'hello' }], text: 'hello' },
    lang: 'en',
    model: 'stub-1',
};

function providers(over: Partial<ProcessingProviders> = {}): ProcessingProviders {
    return {
        transcriber: { transcribe: vi.fn(async () => stubTranscript) },
        denoiser: {
            denoise: vi.fn(async () => ({
                bytes: new Uint8Array([9, 9]),
                mimeType: 'audio/webm',
                model: 'stub-denoiser-1',
            })),
        },
        // Re-encodes to mp3 and shortens, mirroring the real adapter: the
        // trimmer is where the 320kbps inflation is undone, so a result whose
        // mimeType matched its input would not exercise the interesting path.
        trimmer: {
            trim: vi.fn(async () => ({
                bytes: new Uint8Array([7]),
                mimeType: 'audio/mpeg',
                durationMs: 3100,
            })),
        },
        waveform: { waveform: vi.fn(async () => ({ peaks: [0, 50, 100] })) },
        ...over,
    };
}

describe('AudioProcessingService.process', () => {
    let p: ProcessingProviders;
    beforeEach(() => { p = providers(); });

    it('is a no-op when no processing was requested', async () => {
        const { deps, patches, saved } = makeDeps(makePost({ processing: undefined }));
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');
        expect(patches).toEqual([]);
        expect(saved).toEqual([]);
        expect(p.transcriber!.transcribe).not.toHaveBeenCalled();
    });

    it('is a no-op when the post is gone', async () => {
        const { deps, patches } = makeDeps(null);
        await new AudioProcessingService(deps, p).process('vox-pop', 'gone');
        expect(patches).toEqual([]);
    });

    it('transcribes and writes an enrichment with the post StrongRef as subject', async () => {
        const post = makePost({ processing: { transcribe: 'pending', updatedAt: new Date() } });
        const { deps, patches, saved } = makeDeps(post);
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

        expect(saved).toHaveLength(1);
        expect(saved[0].subject).toEqual({ uri: buildPostUri(appDidFor(post.originAppId), post.id), cid: post.cid });
        expect(saved[0].transcript.text).toBe('hello');
        expect(saved[0].model).toBe('stub-1');
        expect(patches).toContainEqual({ transcribe: 'ready' });
    });

    it('denoises: writes a derived blob and records its CID', async () => {
        const post = makePost({ processing: { denoise: 'pending', updatedAt: new Date() } });
        const { deps, patches } = makeDeps(post);
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

        expect(deps.writeDerivedBlob).toHaveBeenCalledTimes(1);
        expect(patches).toContainEqual(
            expect.objectContaining({ denoise: 'ready', processedBlobCid: CLEANED_CID }),
        );
    });

    describe('derived blobs of a post in a space (specs/spaces.md, Phase 2)', () => {
        // A derived blob without its post's space would be stored public, so
        // its proxy URL would play with the signature stripped off: the exact
        // leak signed playback exists to close.
        const SPACE = { type: 'game.bardcast.space.campaign', skey: '3kcampaign2abc' };
        const placed = (processing: Partial<ProcessingState>) =>
            makePost({
                space: { ...SPACE, authorSegment: 'did:web:vox-pop.example' },
                processing: { ...processing, updatedAt: new Date() } as ProcessingState,
            });

        it('writes the denoised blob into the post’s space', async () => {
            const { deps } = makeDeps(placed({ denoise: 'pending' }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(deps.writeDerivedBlob).toHaveBeenCalledWith('vox-pop', expect.any(Uint8Array), 'audio/webm', SPACE);
        });

        it('writes the trimmed blob into the post’s space', async () => {
            const { deps } = makeDeps(placed({ trim: 'pending' }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(deps.writeDerivedBlob).toHaveBeenCalledWith('vox-pop', expect.any(Uint8Array), 'audio/mpeg', SPACE);
        });

        it('carries the space’s authority onto the derived blob, as its original has it', async () => {
            const GROUP = 'did:plc:group0000000000000000000';
            const { deps } = makeDeps(
                makePost({
                    space: { ...SPACE, authorSegment: 'did:web:vox-pop.example' },
                    authority: GROUP,
                    processing: { denoise: 'pending', updatedAt: new Date() } as ProcessingState,
                }),
            );
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(deps.writeDerivedBlob).toHaveBeenCalledWith('vox-pop', expect.any(Uint8Array), 'audio/webm', {
                ...SPACE,
                authority: GROUP,
            });
        });

        it('writes a flat post’s derived blobs with no space', async () => {
            const { deps } = makeDeps(makePost({ processing: { denoise: 'pending', trim: 'pending', updatedAt: new Date() } }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(vi.mocked(deps.writeDerivedBlob).mock.calls.map((c) => c[3])).toEqual([undefined, undefined]);
        });
    });

    it('runs denoise before transcribe, and transcribes the CLEANED audio', async () => {
        const post = makePost({ processing: { transcribe: 'pending', denoise: 'pending', updatedAt: new Date() } });
        const { deps } = makeDeps(post);
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

        // Transcriber received the denoiser's output bytes ([9,9]), not the original ([1,2,3]).
        const call = vi.mocked(p.transcriber!.transcribe).mock.calls[0][0];
        expect(Array.from(call.bytes)).toEqual([9, 9]);
    });

    it('transcribes the cleaned audio when denoise already completed on a prior run', async () => {
        // Idempotent retry: denoise settled last time, transcribe still pending.
        const post = makePost({
            processing: { transcribe: 'pending', denoise: 'ready', processedBlobCid: CLEANED_CID, updatedAt: new Date() },
        });
        const { deps, patches, saved } = makeDeps(post, {
            readBlobBytes: vi.fn(async (_app, cid) =>
                cid === CLEANED_CID ? new Uint8Array([9, 9]) : new Uint8Array([1, 2, 3]),
            ),
        });
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

        // Denoise is NOT re-run (already ready); transcription reads the cleaned bytes.
        expect(deps.writeDerivedBlob).not.toHaveBeenCalled();
        expect(saved).toHaveLength(1);
        const call = vi.mocked(p.transcriber!.transcribe).mock.calls[0][0];
        expect(Array.from(call.bytes)).toEqual([9, 9]);
        expect(patches).toContainEqual({ transcribe: 'ready' });
    });

    it('re-denoises from the ORIGINAL audio, not the existing variant', async () => {
        // Regression: a re-requested denoise (stage back to `pending` while a
        // variant from the prior run persists) must not feed already-denoised
        // audio back through the denoiser — that compounds artifacts and bills
        // a second time. Byte-mutating stages compose from the original.
        const post = makePost({
            processing: { denoise: 'pending', processedBlobCid: CLEANED_CID, updatedAt: new Date() },
        });
        const { deps } = makeDeps(post, {
            readBlobBytes: vi.fn(async (_app, cid) =>
                cid === CLEANED_CID ? new Uint8Array([9, 9]) : new Uint8Array([1, 2, 3]),
            ),
        });
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

        expect(deps.readBlobBytes).toHaveBeenCalledWith('vox-pop', AUDIO_CID);
        const call = vi.mocked(p.denoiser!.denoise).mock.calls[0]![0];
        expect(Array.from(call.bytes)).toEqual([1, 2, 3]);
    });

    it('records the variant mime type, and reads the variant back under it', async () => {
        // Providers transcode (Voice Isolator returns MP3 whatever it is
        // given), so a later pass reading the variant must not label it with
        // the original embed's type.
        const post = makePost({ processing: { denoise: 'pending', updatedAt: new Date() } });
        const transcoding = providers({
            denoiser: { denoise: vi.fn(async () => ({ bytes: new Uint8Array([9, 9]), mimeType: 'audio/mpeg' })) },
        });
        const { deps, patches } = makeDeps(post);
        await new AudioProcessingService(deps, transcoding).process('vox-pop', 'p1');

        expect(patches).toContainEqual(
            expect.objectContaining({ denoise: 'ready', processedMimeType: 'audio/mpeg' }),
        );
    });

    it('transcribes the variant under the variant mime type', async () => {
        const post = makePost({
            processing: {
                transcribe: 'pending',
                denoise: 'ready',
                processedBlobCid: CLEANED_CID,
                processedMimeType: 'audio/mpeg',
                updatedAt: new Date(),
            },
        });
        const { deps } = makeDeps(post, {
            readBlobBytes: vi.fn(async () => new Uint8Array([9, 9])),
        });
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

        // NOT the original embed's audio/webm.
        const call = vi.mocked(p.transcriber!.transcribe).mock.calls[0]![0];
        expect(call.mimeType).toBe('audio/mpeg');
    });

    it('marks a requested stage skipped when its provider is absent', async () => {
        const post = makePost({ processing: { transcribe: 'pending', denoise: 'pending', updatedAt: new Date() } });
        const { deps, patches, saved } = makeDeps(post);
        await new AudioProcessingService(deps, {}).process('vox-pop', 'p1');
        expect(patches).toContainEqual({ transcribe: 'skipped' });
        expect(patches).toContainEqual({ denoise: 'skipped' });
        expect(saved).toEqual([]);
    });

    it('settles every pending stage as skipped when the post has no audio', async () => {
        // Includes the not-yet-implemented stages: a stage with no runner must
        // still settle rather than sit `pending` forever and look like work in
        // flight to a polling client.
        const post = makePost({
            embed: undefined,
            processing: {
                transcribe: 'pending',
                denoise: 'pending',
                trim: 'pending',
                waveform: 'pending',
                updatedAt: new Date(),
            },
        });
        const { deps, patches } = makeDeps(post);
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

        expect(patches).toContainEqual({
            transcribe: 'skipped',
            denoise: 'skipped',
            trim: 'skipped',
            waveform: 'skipped',
        });
    });

    it('leaves already-settled stages alone when the post has no audio', async () => {
        const post = makePost({
            embed: undefined,
            processing: { transcribe: 'pending', denoise: 'ready', updatedAt: new Date() },
        });
        const { deps, patches } = makeDeps(post);
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

        // Only the pending stage is touched — `denoise: 'ready'` is not clobbered.
        expect(patches).toEqual([{ transcribe: 'skipped' }]);
    });

    it('marks a stage failed when its provider throws, without blocking the other stage', async () => {
        const post = makePost({ processing: { transcribe: 'pending', denoise: 'pending', updatedAt: new Date() } });
        const failingDenoise = providers({
            denoiser: { denoise: vi.fn(async () => { throw new Error('provider down'); }) },
        });
        const { deps, patches, saved } = makeDeps(post);
        await new AudioProcessingService(deps, failingDenoise).process('vox-pop', 'p1');

        expect(patches).toContainEqual(expect.objectContaining({ denoise: 'failed' }));
        // Transcription still ran (on the original audio, since denoise failed).
        expect(saved).toHaveLength(1);
        const call = vi.mocked(failingDenoise.transcriber!.transcribe).mock.calls[0][0];
        expect(Array.from(call.bytes)).toEqual([1, 2, 3]);
        expect(patches).toContainEqual({ transcribe: 'ready' });
    });

    describe('processing classes', () => {
        it("passes each stage the class the post's request stored", async () => {
            const post = makePost({
                processing: {
                    denoise: 'pending',
                    transcribe: 'pending',
                    classes: { denoise: 'standard', transcribe: 'premium' },
                    updatedAt: new Date(),
                },
            });
            const { deps } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(vi.mocked(p.denoiser!.denoise).mock.calls[0]![0].processingClass).toBe('standard');
            expect(vi.mocked(p.transcriber!.transcribe).mock.calls[0]![0].processingClass).toBe('premium');
        });

        it('sends no class when none was stored, so the configured list runs as before', async () => {
            const post = makePost({ processing: { denoise: 'pending', updatedAt: new Date() } });
            const { deps } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(vi.mocked(p.denoiser!.denoise).mock.calls[0]![0]).not.toHaveProperty('processingClass');
        });
    });

    describe('transcription hints', () => {
        it("passes the post's text to the transcriber as a hint", async () => {
            const post = makePost({
                text: '  What should we cover on the Vergecast?  ',
                processing: { transcribe: 'pending', updatedAt: new Date() },
            });
            const { deps } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            const call = vi.mocked(p.transcriber!.transcribe).mock.calls[0]![0];
            expect(call.hints).toEqual(['What should we cover on the Vergecast?']);
        });

        it('sends no hints for a post with no text', async () => {
            const post = makePost({ text: '', processing: { transcribe: 'pending', updatedAt: new Date() } });
            const { deps } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            const call = vi.mocked(p.transcriber!.transcribe).mock.calls[0]![0];
            expect(call).not.toHaveProperty('hints');
        });

        it("sends the app's per-post hints first, then the text, then the tenant vocabulary", async () => {
            const post = makePost({
                text: 'What should we cover?',
                processing: {
                    transcribe: 'pending',
                    transcribeHints: ['The Vergecast', ' Nilay Patel '],
                    updatedAt: new Date(),
                },
            });
            const withVocabulary = { ...p, transcribeVocabulary: ['Decoder', 'Vox Media'] };
            const { deps } = makeDeps(post);
            await new AudioProcessingService(deps, withVocabulary).process('vox-pop', 'p1');

            const call = vi.mocked(p.transcriber!.transcribe).mock.calls[0]![0];
            expect(call.hints).toEqual([
                'The Vergecast',
                'Nilay Patel',
                'What should we cover?',
                'Decoder',
                'Vox Media',
            ]);
        });

        it('marks the transcript hinted only when the provider says it used the hints', async () => {
            const post = makePost({ text: 'The Vergecast', processing: { transcribe: 'pending', updatedAt: new Date() } });
            const hinting = providers({
                transcriber: {
                    transcribe: vi.fn(async () => ({ transcript: { segments: [] }, model: 'm', hinted: true })),
                },
            });
            const first = makeDeps(post);
            await new AudioProcessingService(first.deps, hinting).process('vox-pop', 'p1');
            expect(first.saved[0]).toMatchObject({ hinted: true });

            const ignoring = makeDeps(makePost({ text: 'The Vergecast', processing: { transcribe: 'pending', updatedAt: new Date() } }));
            await new AudioProcessingService(ignoring.deps, p).process('vox-pop', 'p1');
            expect(ignoring.saved[0]).not.toHaveProperty('hinted');
        });
    });

    describe('transcriptionHints', () => {
        it('drops blank entries and returns no key when nothing is left', () => {
            expect(transcriptionHints(['  '], '', [])).toEqual({});
            expect(transcriptionHints(undefined, undefined, undefined)).toEqual({});
        });
    });

    describe('denoise provenance', () => {
        // A cleaned variant is a blob CID, not a record, so unlike a transcript
        // it has nowhere of its own to carry which denoiser produced it.
        // `denoiseModel` on the state is that record.

        it('records the denoiser that produced the variant', async () => {
            const post = makePost({ processing: { denoise: 'pending', updatedAt: new Date() } });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(patches).toContainEqual(
                expect.objectContaining({
                    denoise: 'ready',
                    processedBlobCid: CLEANED_CID,
                    denoiseModel: 'stub-denoiser-1',
                }),
            );
        });

        it('overwrites a previous denoiser name when a different one re-runs', async () => {
            // The staleness case, and the reason the write is unconditional.
            // Per-stage provider selection exists so one post CAN meet two
            // denoisers; leaving the old name over new bytes would make the
            // provenance actively misleading rather than merely absent.
            const post = makePost({
                processing: {
                    denoise: 'pending',
                    processedBlobCid: CLEANED_CID,
                    denoiseModel: 'elevenlabs/audio-isolation',
                    updatedAt: new Date(),
                },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(patches).toContainEqual(
                expect.objectContaining({ denoise: 'ready', denoiseModel: 'stub-denoiser-1' }),
            );
        });

        it('records a placeholder when the denoiser names no model', async () => {
            // `DenoiserPort.model` is optional, but the state field cannot go
            // unwritten: the patch skips `undefined`, so silence here would
            // leave the PREVIOUS denoiser's name describing these bytes.
            const post = makePost({ processing: { denoise: 'pending', updatedAt: new Date() } });
            const anonymous = providers({
                denoiser: {
                    denoise: vi.fn(async () => ({
                        bytes: new Uint8Array([9, 9]),
                        mimeType: 'audio/webm',
                    })),
                },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, anonymous).process('vox-pop', 'p1');

            expect(patches).toContainEqual(
                expect.objectContaining({ denoise: 'ready', denoiseModel: 'unnamed' }),
            );
        });

        it('leaves the recorded model alone when denoise fails', async () => {
            // A failed denoise does not touch `processedBlobCid` either — the
            // variant still holds the previous denoiser's output, so the
            // previous name still describes it truthfully.
            const post = makePost({
                processing: {
                    denoise: 'pending',
                    processedBlobCid: CLEANED_CID,
                    denoiseModel: 'elevenlabs/audio-isolation',
                    updatedAt: new Date(),
                },
            });
            const failing = providers({
                denoiser: { denoise: vi.fn(async () => { throw new Error('provider down'); }) },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, failing).process('vox-pop', 'p1');

            expect(patches).toContainEqual(expect.objectContaining({ denoise: 'failed' }));
            expect(patches.some((patch) => 'denoiseModel' in patch)).toBe(false);
        });
    });

    it('skips pending stages when the post has no audio', async () => {
        const post = makePost({ embed: undefined, processing: { transcribe: 'pending', updatedAt: new Date() } });
        const { deps, patches, saved } = makeDeps(post);
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');
        expect(patches).toEqual([{ transcribe: 'skipped' }]);
        expect(saved).toEqual([]);
    });

    it('is idempotent: does not re-run an already-settled stage', async () => {
        const post = makePost({ processing: { transcribe: 'ready', denoise: 'failed', updatedAt: new Date() } });
        const { deps, patches, saved } = makeDeps(post);
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');
        expect(patches).toEqual([]);
        expect(saved).toEqual([]);
        expect(p.transcriber!.transcribe).not.toHaveBeenCalled();
    });

    it('fails a stage when the audio bytes cannot be read', async () => {
        const post = makePost({ processing: { transcribe: 'pending', updatedAt: new Date() } });
        const { deps, patches } = makeDeps(post, { readBlobBytes: vi.fn(async () => null) });
        await new AudioProcessingService(deps, p).process('vox-pop', 'p1');
        expect(patches).toContainEqual(expect.objectContaining({ transcribe: 'failed' }));
    });

    describe('failure reasons', () => {
        const NOW = new Date('2026-07-03T00:00:00Z');

        it('records why a stage failed, from the provider error', async () => {
            const post = makePost({ processing: { denoise: 'pending', updatedAt: new Date() } });
            const failing = providers({
                denoiser: { denoise: vi.fn(async () => { throw new Error('ElevenLabs 401: invalid api key'); }) },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, failing).process('vox-pop', 'p1');

            expect(patches).toEqual([
                { denoise: 'failed', errors: { denoise: { message: 'ElevenLabs 401: invalid api key', at: NOW } } },
            ]);
        });

        it('settles skipped, with no failure recorded, when no provider accepts the clip', async () => {
            // A 1.1 s reply under every denoiser's minimum: nothing went wrong
            // and a redrive would end the same way (specs/processing-profiles.md § 3).
            const post = makePost({ processing: { denoise: 'pending', updatedAt: new Date() } });
            const none = providers({
                denoiser: {
                    denoise: vi.fn(async () => {
                        throw new NoEligibleProviderError('denoise', ['elevenlabs: 1.1s is under the 4.6s minimum']);
                    }),
                },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, none).process('vox-pop', 'p1');

            expect(patches).toEqual([{ denoise: 'skipped' }]);
        });

        it('skips assess, rather than failing it, when transcribe has no eligible provider', async () => {
            const post = makePost({ processing: { transcribe: 'pending', assess: 'pending', updatedAt: new Date() } });
            const none = providers({
                transcriber: {
                    transcribe: vi.fn(async () => {
                        throw new NoEligibleProviderError('transcribe', ['x: too short']);
                    }),
                },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, none).process('vox-pop', 'p1');

            expect(patches).toContainEqual({ transcribe: 'skipped' });
            expect(patches).not.toContainEqual(expect.objectContaining({ transcribe: 'failed' }));
        });

        it('records an unreadable source as the reason', async () => {
            const post = makePost({ processing: { transcribe: 'pending', updatedAt: new Date() } });
            const { deps, patches } = makeDeps(post, { readBlobBytes: vi.fn(async () => null) });
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(patches).toEqual([
                {
                    transcribe: 'failed',
                    errors: { transcribe: { message: 'the source audio blob could not be read', at: NOW } },
                },
            ]);
        });

        it('keeps every recorded reason, since the store merges only the top level', async () => {
            const earlier = { message: 'trim timed out', at: new Date('2026-07-01T00:00:00Z') };
            const post = makePost({
                processing: { transcribe: 'pending', trim: 'failed', errors: { trim: earlier }, updatedAt: new Date() },
            });
            const failing = providers({
                transcriber: { transcribe: vi.fn(async () => { throw new Error('stt down'); }) },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, failing).process('vox-pop', 'p1');

            expect(patches).toEqual([
                {
                    transcribe: 'failed',
                    errors: { trim: earlier, transcribe: { message: 'stt down', at: NOW } },
                },
            ]);
        });

        it('clears a stage\'s reason when it next succeeds, and leaves the others', async () => {
            const denoiseErr = { message: 'provider down', at: new Date('2026-07-01T00:00:00Z') };
            const trimErr = { message: 'trim timed out', at: new Date('2026-07-01T00:00:00Z') };
            const post = makePost({
                processing: {
                    denoise: 'pending',
                    trim: 'failed',
                    errors: { denoise: denoiseErr, trim: trimErr },
                    updatedAt: new Date(),
                },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(patches[0]).toMatchObject({ denoise: 'ready', errors: { trim: trimErr } });
            expect(patches[0].errors).not.toHaveProperty('denoise');
        });

        it('writes no errors key on a clean pass', async () => {
            const post = makePost({ processing: { transcribe: 'pending', updatedAt: new Date() } });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');
            expect(patches).toEqual([{ transcribe: 'ready' }]);
        });

        it('bounds a long provider message', async () => {
            expect(stageErrorMessage(new Error('x'.repeat(1000)))).toHaveLength(MAX_STAGE_ERROR_LENGTH);
            expect(stageErrorMessage('plain reason')).toBe('plain reason');
            expect(stageErrorMessage({})).toBe('stage threw without a message');
        });
    });

    describe('trim', () => {
        it('settles the variant with its duration and re-encoded type', async () => {
            const { deps, patches } = makeDeps(makePost({
                processing: { trim: 'pending', updatedAt: new Date() },
            }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(patches).toContainEqual({
                trim: 'ready',
                processedBlobCid: CLEANED_CID,
                processedMimeType: 'audio/mpeg',
                processedDurationMs: 3100,
                derivedBlobCids: [CLEANED_CID],
            });
        });

        it('trims the DENOISED bytes, composing both stages into one variant', async () => {
            // The property that makes denoise+trim one artifact rather than
            // two: trim reads `working`, which denoise reassigned in this pass.
            const { deps, patches } = makeDeps(makePost({
                processing: { denoise: 'pending', trim: 'pending', updatedAt: new Date() },
            }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(Array.from(vi.mocked(p.trimmer!.trim).mock.calls[0][0].bytes)).toEqual([9, 9]);
            // Two writes, but the LAST settle is the composed variant — the
            // trimmed bytes, not the denoiser's intermediate output.
            const settled = patches.filter((patch) => patch.processedBlobCid).at(-1);
            expect(settled?.processedMimeType).toBe('audio/mpeg');
            expect(settled?.processedDurationMs).toBe(3100);
        });

        it('records both variants it wrote, so a delete can find the superseded one', async () => {
            // The denoised blob is replaced by the trimmed one within the pass,
            // but it still holds the person's voice; without the list nothing
            // would name it (specs/deletion.md § 1.1).
            const { deps, patches } = makeDeps(makePost({
                processing: {
                    denoise: 'pending',
                    trim: 'pending',
                    derivedBlobCids: ['bafkreiearlier'],
                    updatedAt: new Date(),
                },
            }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            const lists = patches.map((patch) => patch.derivedBlobCids).filter(Boolean);
            expect(lists).toEqual([
                ['bafkreiearlier', CLEANED_CID],
                ['bafkreiearlier', CLEANED_CID, 'bafkrei2'],
            ]);
        });

        it('runs after denoise, never before', async () => {
            // Ordering is load-bearing: silence detection needs the noise floor
            // gone, so trimming first would find nothing to trim.
            const { deps, patches } = makeDeps(makePost({
                processing: { denoise: 'pending', trim: 'pending', updatedAt: new Date() },
            }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(patches.findIndex((patch) => patch.denoise === 'ready')).toBeLessThan(
                patches.findIndex((patch) => patch.trim === 'ready'),
            );
        });

        it('trims the denoised variant when denoise settled in an EARLIER pass', async () => {
            // The composition bug step 5 introduces: `trim: 'pending'` makes
            // `rerunningByteMutating` true, which resets the source to the
            // ORIGINAL. Denoise is already `ready` so it does not re-run, and
            // trim would silently operate on the noisy original — discarding
            // the denoised audio while the state still claims denoise `ready`.
            const { deps } = makeDeps(
                makePost({
                    processing: {
                        denoise: 'ready',
                        trim: 'pending',
                        processedBlobCid: CLEANED_CID,
                        processedMimeType: 'audio/webm',
                        updatedAt: new Date(),
                    },
                }),
                {
                    readBlobBytes: vi.fn(async (_app: string, cid: string) =>
                        cid === CLEANED_CID ? new Uint8Array([9, 9]) : new Uint8Array([1, 2, 3]),
                    ),
                },
            );
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(Array.from(vi.mocked(p.trimmer!.trim).mock.calls[0][0].bytes)).toEqual([9, 9]);
        });

        it('re-applies a ready trim when denoise re-runs ahead of it', async () => {
            // The mirror of the case above. Denoise re-running rebuilds the
            // variant from the original, so a trim sitting `ready` describes
            // audio that no longer exists — leaving it alone would serve an
            // untrimmed variant while the state claims trim `ready`.
            const { deps, patches } = makeDeps(makePost({
                processing: {
                    denoise: 'pending',
                    trim: 'ready',
                    processedBlobCid: CLEANED_CID,
                    updatedAt: new Date(),
                },
            }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(p.trimmer!.trim).toHaveBeenCalledTimes(1);
            // Marked pending before re-running, so a pass that dies partway
            // leaves outstanding work rather than a `ready` link that is gone.
            expect(patches.some((patch) => patch.trim === 'pending')).toBe(true);
            expect(patches.findIndex((patch) => patch.trim === 'pending')).toBeLessThan(
                patches.findIndex((patch) => patch.trim === 'ready'),
            );
        });

        it('does not activate a skipped link when a neighbour re-runs', async () => {
            // `skipped` means the deployment cannot do it; a neighbour's re-run
            // is not a reason to start.
            const { deps, patches } = makeDeps(makePost({
                processing: { denoise: 'pending', trim: 'skipped', updatedAt: new Date() },
            }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(p.trimmer!.trim).not.toHaveBeenCalled();
            expect(patches.some((patch) => patch.trim === 'pending')).toBe(false);
        });

        it('keeps the variant when a pending link has no runner', async () => {
            // Denoise re-requested after the key went away, with a trim already
            // applied. Letting the unrunnable denoise set the restart point
            // would rebuild from the original and re-trim raw audio, destroying
            // the denoised variant and putting nothing in its place.
            const noDenoiser = providers({ denoiser: undefined });
            const { deps, patches } = makeDeps(makePost({
                processing: {
                    denoise: 'pending',
                    trim: 'ready',
                    processedBlobCid: CLEANED_CID,
                    updatedAt: new Date(),
                },
            }));
            await new AudioProcessingService(deps, noDenoiser).process('vox-pop', 'p1');

            expect(patches).toContainEqual({ denoise: 'skipped' });
            // The variant is untouched: nothing re-ran, nothing was written.
            expect(deps.writeDerivedBlob).not.toHaveBeenCalled();
            expect(p.trimmer!.trim).not.toHaveBeenCalled();
            expect(patches.some((patch) => patch.processedBlobCid)).toBe(false);
        });

        it('never downgrades a ready link the chain cannot re-run', async () => {
            // #42's rule, inside the chain: denoise re-runs, but trim is ready
            // with no trimmer. Marking it would settle it `skipped` — "never
            // attempted" — for work that was in fact done.
            const noTrimmer = providers({ trimmer: undefined });
            const { deps, patches } = makeDeps(makePost({
                processing: {
                    denoise: 'pending',
                    trim: 'ready',
                    processedBlobCid: CLEANED_CID,
                    updatedAt: new Date(),
                },
            }));
            await new AudioProcessingService(deps, noTrimmer).process('vox-pop', 'p1');

            expect(patches.some((patch) => patch.trim === 'skipped')).toBe(false);
            expect(patches.some((patch) => patch.trim === 'pending')).toBe(false);
            // Denoise still ran — it has a runner.
            expect(deps.writeDerivedBlob).toHaveBeenCalledTimes(1);
        });

        it('marks trim skipped when no trimmer is wired', async () => {
            const { deps, patches } = makeDeps(makePost({
                processing: { trim: 'pending', updatedAt: new Date() },
            }));
            await new AudioProcessingService(deps, providers({ trimmer: undefined })).process('vox-pop', 'p1');

            expect(patches).toEqual([{ trim: 'skipped' }]);
        });

        it('marks trim failed when the trimmer throws, leaving the variant alone', async () => {
            const failing = providers({
                trimmer: { trim: vi.fn(async () => { throw new Error('decode failed'); }) },
            });
            const { deps, patches } = makeDeps(makePost({
                processing: { trim: 'pending', updatedAt: new Date() },
            }));
            await new AudioProcessingService(deps, failing).process('vox-pop', 'p1');

            expect(patches).toEqual([expect.objectContaining({ trim: 'failed' })]);
            expect(deps.writeDerivedBlob).not.toHaveBeenCalled();
        });

        it('recomputes a ready transcript after trimming', async () => {
            // Trim is byte-mutating, so it invalidates derived artifacts the
            // same way denoise does — with no denoise involved at all.
            const { deps, patches, saved } = makeDeps(makePost({
                processing: { trim: 'pending', transcribe: 'ready', updatedAt: new Date() },
            }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(patches.some((patch) => patch.transcribe === 'pending')).toBe(true);
            expect(saved).toHaveLength(1);
            // Transcribed from the TRIMMED bytes, not the pre-trim audio.
            expect(Array.from(vi.mocked(p.transcriber!.transcribe).mock.calls[0][0].bytes)).toEqual([7]);
        });
    });

    describe('auto-recompute', () => {
        /** Denoise newly requested on a post that already carries a transcript. */
        const recomputeCase = (over: Partial<ProcessingState> = {}) =>
            makePost({
                processing: {
                    denoise: 'pending',
                    transcribe: 'ready',
                    updatedAt: new Date(),
                    ...over,
                },
            });

        it('re-transcribes the cleaned audio when denoise completes', async () => {
            const { deps, patches, saved } = makeDeps(recomputeCase());
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            // Marked pending before the re-run: a pass that dies mid-recompute
            // must leave outstanding work, not a `ready` stale transcript.
            expect(patches.some((patch) => patch.transcribe === 'pending')).toBe(true);
            expect(patches.some((patch) => patch.transcribe === 'ready')).toBe(true);
            expect(patches.findIndex((patch) => patch.transcribe === 'pending')).toBeLessThan(
                patches.findIndex((patch) => patch.transcribe === 'ready'),
            );
            expect(saved).toHaveLength(1);
            // The new transcript is of the DENOISER's output, not the original.
            const call = vi.mocked(p.transcriber!.transcribe).mock.calls[0][0];
            expect(Array.from(call.bytes)).toEqual([9, 9]);
        });

        it('leaves the derived artifact alone when reprocess is false', async () => {
            const { deps, patches, saved } = makeDeps(recomputeCase({ reprocess: false }));
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(saved).toEqual([]);
            expect(p.transcriber!.transcribe).not.toHaveBeenCalled();
            expect(patches.some((patch) => patch.transcribe === 'pending')).toBe(false);
            // Denoise itself still ran — opting out of recompute is not opting
            // out of the stage that triggered it.
            expect(deps.writeDerivedBlob).toHaveBeenCalledTimes(1);
        });

        it('never downgrades a ready stage the deployment cannot recompute', async () => {
            // A denoiser with no transcriber. Recomputing `transcribe` would
            // mark it pending, find no runner, and settle it `skipped` — i.e.
            // "never attempted", while the transcript of the OLD audio is still
            // saved and readable. Leaving it `ready` is stale but true.
            //
            // Currently unreachable via resolveProviders (both providers share
            // one API key), but trim in step 5 is local compute: it sets
            // variantChanged with no key configured, and so no transcriber.
            const denoiseOnly = providers({ transcriber: undefined });
            const { deps, patches, saved } = makeDeps(recomputeCase());
            await new AudioProcessingService(deps, denoiseOnly).process('vox-pop', 'p1');

            // Per-key, not toContainEqual: recompute writes ONE patch covering
            // every stage in the set, so a whole-object match stops seeing a
            // regression the moment a second derived stage is live.
            expect(patches.some((patch) => patch.transcribe === 'pending')).toBe(false);
            expect(patches.some((patch) => patch.transcribe === 'skipped')).toBe(false);
            expect(saved).toEqual([]);
            // The stage that could run still did.
            expect(deps.writeDerivedBlob).toHaveBeenCalledTimes(1);
        });

        it('does not recompute when the byte-mutating stage failed', async () => {
            const failing = providers({ denoiser: { denoise: vi.fn(async () => { throw new Error('nope'); }) } });
            const { deps, patches, saved } = makeDeps(recomputeCase());
            await new AudioProcessingService(deps, failing).process('vox-pop', 'p1');

            // No new variant ⇒ the existing transcript still describes the
            // audio being served, so recomputing it would only bill again.
            expect(patches).toContainEqual(expect.objectContaining({ denoise: 'failed' }));
            expect(patches).not.toContainEqual({ transcribe: 'pending' });
            expect(saved).toEqual([]);
        });

        it('does not recompute a derived stage that has no artifact yet', async () => {
            // transcribe `skipped`, not `ready` — nothing to invalidate.
            const post = makePost({
                processing: { denoise: 'pending', transcribe: 'skipped', updatedAt: new Date() },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(patches).not.toContainEqual({ transcribe: 'pending' });
            expect(p.transcriber!.transcribe).not.toHaveBeenCalled();
        });

        it('never marks a byte-mutating stage pending — recompute cannot cascade', async () => {
            // The property that makes recompute terminate: derived stages are
            // pure analysis, so no byte-mutating stage depends on one. If this
            // ever fails, denoise→transcribe→denoise loops and bills forever.
            const post = makePost({
                processing: { denoise: 'pending', transcribe: 'ready', updatedAt: new Date() },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            for (const stage of BYTE_MUTATING_STAGES) {
                expect(patches.filter((patch) => patch[stage] === 'pending')).toEqual([]);
            }
            expect(deps.writeDerivedBlob).toHaveBeenCalledTimes(1);
        });
    });

    describe('waveform', () => {
        it('writes the peaks and the ready status in one patch', async () => {
            const post = makePost({ processing: { waveform: 'pending', updatedAt: new Date() } });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            // One patch, not two. Split, a crash between them leaves `ready`
            // over absent peaks and no pending stage to make a retry fix it.
            expect(patches).toEqual([{ waveform: 'ready', waveformPeaks: [0, 50, 100] }]);
        });

        it('computes over the processed variant, not the original', async () => {
            // The whole point of running after the byte-mutating chain: peaks
            // of the original would describe audio the post no longer serves.
            const post = makePost({
                processing: { denoise: 'pending', waveform: 'pending', updatedAt: new Date() },
            });
            const { deps } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            const call = vi.mocked(p.waveform!.waveform).mock.calls[0][0];
            expect(Array.from(call.bytes)).toEqual([9, 9]);
        });

        it('recomputes when a byte-mutating stage changes the variant', async () => {
            const post = makePost({
                processing: { trim: 'pending', waveform: 'ready', updatedAt: new Date() },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(patches.findIndex((patch) => patch.waveform === 'pending')).toBeLessThan(
                patches.findIndex((patch) => patch.waveform === 'ready'),
            );
            // Trim re-encodes to mp3, so the peaks must come from those bytes.
            const call = vi.mocked(p.waveform!.waveform).mock.calls[0][0];
            expect(Array.from(call.bytes)).toEqual([7]);
            expect(call.mimeType).toBe('audio/mpeg');
        });

        it('settles skipped when no waveform provider is wired', async () => {
            const post = makePost({ processing: { waveform: 'pending', updatedAt: new Date() } });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, providers({ waveform: undefined })).process(
                'vox-pop',
                'p1',
            );

            // `skipped`, never a permanent `pending` that reads as work in
            // flight — nothing was produced, so that reading is accurate.
            expect(patches).toEqual([{ waveform: 'skipped' }]);
        });

        it('leaves stale peaks ready when the variant changes with no runner', async () => {
            // The stranded case from step 4, now reachable for waveform:
            // marking it pending would settle it `skipped` — "never attempted"
            // — while the peaks it already produced stay saved and readable.
            const post = makePost({
                processing: { trim: 'pending', waveform: 'ready', updatedAt: new Date() },
            });
            const { deps, patches } = makeDeps(post);
            await new AudioProcessingService(deps, providers({ waveform: undefined })).process(
                'vox-pop',
                'p1',
            );

            expect(patches.some((patch) => patch.waveform !== undefined)).toBe(false);
        });

        it('fails the stage without touching the peaks when the provider throws', async () => {
            const post = makePost({ processing: { waveform: 'pending', updatedAt: new Date() } });
            const { deps, patches } = makeDeps(post);
            const failing = providers({
                waveform: { waveform: vi.fn(async () => { throw new Error('decode failed'); }) },
            });
            await new AudioProcessingService(deps, failing).process('vox-pop', 'p1');

            // No `waveformPeaks` key at all: a failed decode must leave the
            // client's original peaks in place rather than blanking them.
            expect(patches).toEqual([expect.objectContaining({ waveform: 'failed' })]);
        });

        it('does not suppress peaks when transcribe fails', async () => {
            // Both are derived and neither reads the other's artifact, so the
            // two must settle independently.
            const post = makePost({
                processing: { transcribe: 'pending', waveform: 'pending', updatedAt: new Date() },
            });
            const { deps, patches } = makeDeps(post);
            const failing = providers({
                transcriber: { transcribe: vi.fn(async () => { throw new Error('api down'); }) },
            });
            await new AudioProcessingService(deps, failing).process('vox-pop', 'p1');

            expect(patches).toContainEqual(expect.objectContaining({ transcribe: 'failed' }));
            expect(patches).toContainEqual({ waveform: 'ready', waveformPeaks: [0, 50, 100] });
        });
    });

    /**
     * The lease. Queue delivery is at-least-once, so these assert the property
     * that makes a duplicate delivery harmless: the second runner does no
     * work, bills nothing, and writes nothing.
     */
    describe('lease', () => {
        function pendingPost() {
            return makePost({
                processing: { denoise: 'pending', transcribe: 'pending', updatedAt: new Date() },
            });
        }

        /**
         * The lease `process()` derives from the frozen `deps.now()` clock.
         *
         * Derived from `PROCESSING_LEASE_MS` rather than restating its value.
         * These assertions are about the service reading the constant off the
         * right clock, not about what the constant is — and when the lease
         * widened for the Queues cutover, a hardcoded 15 minutes here failed as
         * if the code had broken. What the value must SATISFY is asserted
         * separately, against the execution ceiling.
         */
        function claimedLease() {
            return new Date(new Date('2026-07-03T00:00:00Z').getTime() + PROCESSING_LEASE_MS);
        }

        it('does no work when the claim is declined', async () => {
            // The duplicate-delivery case. Without the lease both runners see
            // `denoise: 'pending'` and both pay ElevenLabs for the same post.
            const { deps, patches, saved } = makeDeps(pendingPost(), {
                claimProcessingLease: vi.fn(async () => false),
            });

            const ran = await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            // `false` is the signal the worker turns into `ran: false`, so a
            // redelivery reads as "already handled" rather than as fresh work.
            expect(ran).toBe(false);
            expect(patches).toEqual([]);
            expect(saved).toEqual([]);
            expect(p.denoiser!.denoise).not.toHaveBeenCalled();
            // Not even read: a declined claim must cost one transaction, not a
            // full pass that happens to write nothing.
            expect(deps.getPostById).not.toHaveBeenCalled();
        });

        it('hasPendingWork is true only while a stage is still pending', async () => {
            const ask = (post: AudioPostRecord | null) =>
                new AudioProcessingService(makeDeps(post).deps, p).hasPendingWork('vox-pop', 'p1');

            expect(await ask(pendingPost())).toBe(true);
            expect(await ask(null)).toBe(false);
            expect(await ask({ ...pendingPost(), processing: undefined })).toBe(false);
            expect(
                await ask({ ...pendingPost(), processing: { denoise: 'ready', updatedAt: new Date() } as ProcessingState }),
            ).toBe(false);
        });

        it('reports that it ran when the claim is granted', async () => {
            const { deps } = makeDeps(pendingPost());

            const ran = await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(ran).toBe(true);
        });

        it('claims before reading the post', async () => {
            // Ordering is the whole point. A claim taken after the read would
            // let both runners load the same `pending` state first and only
            // then contend, which is the race with extra steps.
            const order: string[] = [];
            const { deps } = makeDeps(pendingPost(), {
                claimProcessingLease: vi.fn(async () => { order.push('claim'); return true; }),
                getPostById: vi.fn(async () => { order.push('read'); return null; }),
            });

            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(order).toEqual(['claim', 'read']);
        });

        it('claims a lease that expires ahead of the deps clock', async () => {
            const claim = vi.fn(async () => true);
            const { deps } = makeDeps(pendingPost(), { claimProcessingLease: claim });

            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            // Derived from `deps.now()`, not `Date.now()`, so the expiry is on
            // the same clock as every other timestamp the service writes.
            const [, , leaseUntil] = claim.mock.calls[0] as unknown as [string, string, Date];
            expect(leaseUntil.getTime()).toBe(claimedLease().getTime());
        });

        it('releases the lease when the pass succeeds', async () => {
            const { deps } = makeDeps(pendingPost());

            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(deps.releaseProcessingLease).toHaveBeenCalledWith('vox-pop', 'p1', claimedLease());
        });

        it('releases the lease when the pass throws', async () => {
            // A stage's own try/catch settles it `failed`, but an error from
            // outside those blocks (storage down, here) escapes. Held to
            // expiry, the post would be unprocessable for the full TTL over a
            // fault that has already passed.
            const { deps } = makeDeps(pendingPost(), {
                getPostById: vi.fn(async () => { throw new Error('database down'); }),
            });

            await expect(
                new AudioProcessingService(deps, p).process('vox-pop', 'p1'),
            ).rejects.toThrow('database down');

            expect(deps.releaseProcessingLease).toHaveBeenCalledWith('vox-pop', 'p1', claimedLease());
        });

        it('releases with the token it claimed, so a lapsed pass cannot clear a successor', async () => {
            // The fencing property. Release is not "delete this post's lease",
            // it is "delete the lease IF it is still mine" — and the adapter
            // can only honour that if the service hands back what it claimed.
            // Same value, not merely some Date: a release carrying a different
            // token would clear whatever the next runner holds.
            const claim = vi.fn(async () => true);
            const { deps } = makeDeps(pendingPost(), { claimProcessingLease: claim });

            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            const [, , claimedUntil] = claim.mock.calls[0] as unknown as [string, string, Date];
            const [, , releasedUntil] = (deps.releaseProcessingLease as ReturnType<typeof vi.fn>).mock
                .calls[0] as unknown as [string, string, Date];
            expect(releasedUntil.getTime()).toBe(claimedUntil.getTime());
        });

        it('does not release a lease it never held', async () => {
            // Releasing after a declined claim would clear the OTHER runner's
            // lease, handing its post to a third delivery mid-pass — turning
            // the safeguard into a way to cause the overlap.
            const { deps } = makeDeps(pendingPost(), {
                claimProcessingLease: vi.fn(async () => false),
            });

            await new AudioProcessingService(deps, p).process('vox-pop', 'p1');

            expect(deps.releaseProcessingLease).not.toHaveBeenCalled();
        });
    });

    describe('assess', () => {
        function makeAssessor(over?: Partial<AssessorPort>): AssessorPort {
            return {
                assess: vi.fn(async (input) => ({
                    answers: Object.fromEntries(
                        input.questions.map((q) => {
                            if (q.kind === 'boolean') {
                                return [q.id, { distribution: { true: 0.85, false: 0.15 }, top: 'true' }];
                            }
                            if (q.kind === 'choice') {
                                return [
                                    q.id,
                                    {
                                        distribution: { yes: 0.7, partly: 0.2, no: 0.1 },
                                        top: 'yes',
                                    },
                                ];
                            }
                            return [
                                q.id,
                                {
                                    distribution: { '1': 0.05, '2': 0.05, '3': 0.1, '4': 0.3, '5': 0.5 },
                                    top: '5',
                                },
                            ];
                        }),
                    ),
                    model: '@cf/cloudflare/clef-flash',
                })),
                ...over,
            };
        }

        it('runs after transcribe, reads its transcript, and saves an assessment record', async () => {
            const savedAssessments: AssessmentEnrichmentRecord[] = [];
            const assessor = makeAssessor();
            const post = makePost({
                processing: {
                    transcribe: 'pending',
                    assess: 'pending',
                    updatedAt: new Date('2026-07-03T00:00:00Z'),
                },
            });
            const { deps, patches } = makeDeps(post, {
                saveAssessment: vi.fn(async (_app, rec) => {
                    savedAssessments.push(rec);
                }),
                newAssessmentId: vi.fn(() => 'a1'),
            });

            await new AudioProcessingService(deps, { ...p, assessor }).process('vox-pop', 'p1');

            expect(assessor.assess).toHaveBeenCalledTimes(1);
            expect((assessor.assess as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({
                text: 'hello',
            });
            expect(savedAssessments).toHaveLength(1);
            expect(savedAssessments[0]).toMatchObject({
                id: 'a1',
                subject: { uri: buildPostUri(appDidFor('vox-pop'), 'p1'), cid: 'bafyreipost' },
                sets: [{ name: 'quality', version: 1 }],
                model: '@cf/cloudflare/clef-flash',
            });
            const speech = savedAssessments[0]!.answers.find((a) => a.id === 'quality.speech');
            expect(speech).toEqual({
                id: 'quality.speech',
                top: 'true',
                distribution: [
                    { value: 'true', probability: 850 },
                    { value: 'false', probability: 150 },
                ],
            });
            expect(patches).toEqual([{ transcribe: 'ready' }, { assess: 'ready' }]);
        });

        it('settles assess as skipped without calling the port when no transcript exists', async () => {
            const assessor = makeAssessor();
            const post = makePost({
                processing: {
                    assess: 'pending',
                    updatedAt: new Date('2026-07-03T00:00:00Z'),
                },
            });
            const { deps, patches } = makeDeps(post, {
                getTranscriptBySubjectUri: vi.fn(async () => null),
            });

            await new AudioProcessingService(deps, { ...p, assessor }).process('vox-pop', 'p1');

            expect(assessor.assess).not.toHaveBeenCalled();
            expect(patches).toEqual([{ assess: 'skipped' }]);
        });

        it('settles assess as failed without calling the port when transcribe fails', async () => {
            const assessor = makeAssessor();
            const post = makePost({
                processing: {
                    transcribe: 'pending',
                    assess: 'pending',
                    updatedAt: new Date('2026-07-03T00:00:00Z'),
                },
            });
            const { deps, patches } = makeDeps(post);
            const failingTranscriber = {
                transcribe: vi.fn(async () => {
                    throw new Error('stt down');
                }),
            };

            await new AudioProcessingService(deps, {
                ...p,
                transcriber: failingTranscriber,
                assessor,
            }).process('vox-pop', 'p1');

            expect(assessor.assess).not.toHaveBeenCalled();
            expect(patches).toEqual([
                expect.objectContaining({ transcribe: 'failed' }),
                expect.objectContaining({ assess: 'failed' }),
            ]);
        });

        it('still runs assess when the transcript is empty (silence)', async () => {
            const assessor = makeAssessor();
            const post = makePost({
                processing: {
                    transcribe: 'pending',
                    assess: 'pending',
                    updatedAt: new Date('2026-07-03T00:00:00Z'),
                },
            });
            const { deps, patches } = makeDeps(post, {
                saveAssessment: vi.fn(async () => undefined),
            });
            const silentTranscriber = {
                transcribe: vi.fn(async () => ({
                    transcript: { segments: [], text: '' },
                    model: 'stub-1',
                })),
            };

            await new AudioProcessingService(deps, {
                ...p,
                transcriber: silentTranscriber,
                assessor,
            }).process('vox-pop', 'p1');

            expect(assessor.assess).toHaveBeenCalledWith(expect.objectContaining({ text: '' }));
            expect(patches).toEqual([{ transcribe: 'ready' }, { assess: 'ready' }]);
        });

        it('re-marks a ready assess as pending and recomputes when transcribe re-runs', async () => {
            const assessor = makeAssessor();
            const post = makePost({
                processing: {
                    transcribe: 'pending',
                    assess: 'ready',
                    updatedAt: new Date('2026-07-03T00:00:00Z'),
                },
            });
            const { deps, patches } = makeDeps(post, {
                saveAssessment: vi.fn(async () => undefined),
            });

            await new AudioProcessingService(deps, { ...p, assessor }).process('vox-pop', 'p1');

            expect(patches).toEqual([
                { assess: 'pending' },
                { transcribe: 'ready' },
                { assess: 'ready' },
            ]);
            expect(assessor.assess).toHaveBeenCalledTimes(1);
        });

        it('leaves a ready assess alone when reprocess is false', async () => {
            const assessor = makeAssessor();
            const post = makePost({
                processing: {
                    transcribe: 'pending',
                    assess: 'ready',
                    reprocess: false,
                    updatedAt: new Date('2026-07-03T00:00:00Z'),
                },
            });
            const { deps, patches } = makeDeps(post, {
                saveAssessment: vi.fn(async () => undefined),
            });

            await new AudioProcessingService(deps, { ...p, assessor }).process('vox-pop', 'p1');

            expect(assessor.assess).not.toHaveBeenCalled();
            expect(patches).toEqual([{ transcribe: 'ready' }]);
        });

        it('drops relevance questions for a non-reply post and includes them with parent context for a reply', async () => {
            const assessor = makeAssessor();
            const savedAssessments: AssessmentEnrichmentRecord[] = [];

            // 1. Prompt (non-reply): relevance questions must be omitted
            const promptPost = makePost({
                kind: 'prompt',
                processing: {
                    transcribe: 'pending',
                    assess: 'pending',
                    updatedAt: new Date('2026-07-03T00:00:00Z'),
                },
            });
            const { deps: promptDeps } = makeDeps(promptPost, {
                saveAssessment: vi.fn(async (_app, rec) => {
                    savedAssessments.push(rec);
                }),
            });

            await new AudioProcessingService(promptDeps, {
                ...p,
                assessor,
                assessSets: [QUALITY_SET, RELEVANCE_SET],
            }).process('vox-pop', 'p1');

            const promptInput = (assessor.assess as ReturnType<typeof vi.fn>).mock.calls[0]![0];
            expect(promptInput.questions.map((q: { id: string }) => q.id)).toEqual([
                'quality.speech',
                'quality.intelligible',
                'quality.substantive',
            ]);
            expect(promptInput.parent).toBeUndefined();
            expect(savedAssessments[0]!.sets).toEqual([{ name: 'quality', version: 1 }]);

            // 2. Reply: relevance questions included + parent context passed
            const parentUri = buildPostUri(appDidFor('vox-pop'), 'root1');
            const replyPost = makePost({
                id: 'r1',
                kind: 'reply',
                rootAuthorId: 'u0',
                reply: {
                    root: { uri: parentUri, cid: 'bafyreiroot' },
                    parent: { uri: parentUri, cid: 'bafyreiroot' },
                },
                processing: {
                    transcribe: 'pending',
                    assess: 'pending',
                    updatedAt: new Date('2026-07-03T00:00:00Z'),
                },
            });
            const { deps: replyDeps } = makeDeps(replyPost, {
                getParentContextByUri: vi.fn(async () => ({
                    text: 'What is your favorite book?',
                    transcript: 'Tell me about your favorite book.',
                })),
                saveAssessment: vi.fn(async (_app, rec) => {
                    savedAssessments.push(rec);
                }),
            });

            await new AudioProcessingService(replyDeps, {
                ...p,
                assessor,
                assessSets: [QUALITY_SET, RELEVANCE_SET],
            }).process('vox-pop', 'r1');

            const replyInput = (assessor.assess as ReturnType<typeof vi.fn>).mock.calls[1]![0];
            expect(replyInput.questions.map((q: { id: string }) => q.id)).toEqual([
                'quality.speech',
                'quality.intelligible',
                'quality.substantive',
                'relevance.answers',
                'relevance.on_topic',
            ]);
            expect(replyInput.parent).toEqual({
                text: 'What is your favorite book?',
                transcript: 'Tell me about your favorite book.',
            });
            expect(savedAssessments[1]!.sets).toEqual([
                { name: 'quality', version: 1 },
                { name: 'relevance', version: 1 },
            ]);
        });
    });
});

describe('the lease / execution-ceiling invariant', () => {
    it('gives the lease strictly more room than any runtime will let a pass use', () => {
        // The whole reason both constants exist. A runner permitted to run as
        // long as its own lease is one whose claim can expire while it is still
        // writing, letting a second runner start underneath it — the
        // concurrent-write hazard the lease exists to close, reached from the
        // one direction the lease cannot defend against.
        //
        // These were the SAME number until the Queues cutover: 15 minutes each,
        // because the dispatch deadline derived from the lease. Equality reads
        // as "the delivery never outlives the claim" and is really the boundary
        // case where the hazard is live rather than excluded. A test is the
        // right place for this because nothing else fails when it stops
        // holding — the overlap is rare, silent, and shows up as a double-billed
        // stage or a clobbered record rather than as an error.
        expect(PROCESSING_LEASE_MS).toBeGreaterThan(PROCESSING_EXECUTION_CEILING_MS);
    });

    it('leaves a margin worth having, not an epsilon', () => {
        // A one-second gap would satisfy the assertion above and defend
        // nothing: the ceiling is enforced by killing the pass, and a killed
        // pass can keep running briefly before it stops. The margin has to
        // cover that, so it is stated as a fraction of the ceiling rather than
        // left to whatever the two constants happen to differ by.
        const margin = PROCESSING_LEASE_MS - PROCESSING_EXECUTION_CEILING_MS;
        expect(margin).toBeGreaterThanOrEqual(PROCESSING_EXECUTION_CEILING_MS / 4);
    });
});
