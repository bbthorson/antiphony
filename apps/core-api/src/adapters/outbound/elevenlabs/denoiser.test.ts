import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ProviderInputRejectedError } from '@antiphony/core/ports/provider-errors';
import { elevenLabsDenoiser } from './denoiser.js';

/**
 * Unit tests for the Voice Isolator adapter, with `fetch` mocked — the live
 * behavior these encode was verified against the real API first (see
 * `specs/archive/enrichment-pipeline-plan.md` step 3).
 *
 * The property under test is almost entirely about the RESULT MIME TYPE. The
 * endpoint transcodes to MP3 whatever it is given, so echoing the input type
 * would store MP3 bytes under the caller's original label and silently break
 * browser playback.
 */

const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]); // "ID3.."

// A real `Response`, not a duck-typed literal. The client reconstructs the
// response after draining it, so a fake `headers` bag that only answers `get`
// would survive the test while losing every header in production.
function mockResponse(body: Uint8Array, contentType: string | null, status = 200) {
    return new Response(new Uint8Array(body), {
        status,
        statusText: 'OK',
        ...(contentType ? { headers: { 'content-type': contentType } } : {}),
    });
}

const fetchMock = vi.fn();
let savedKey: string | undefined;

beforeEach(() => {
    savedKey = process.env.ELEVENLABS_API_KEY;
    process.env.ELEVENLABS_API_KEY = 'test-key';
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
});

afterEach(() => {
    // Restore, don't delete. Deleting would clear a developer's real key for
    // every test that runs after this file in the same process, silently
    // changing how those tests resolve providers — the same class of env
    // pollution this suite's sibling files already guard against.
    if (savedKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = savedKey;
    vi.unstubAllGlobals();
});

describe('elevenLabsDenoiser', () => {
    it('reports the RESPONSE content type, not the input type', async () => {
        // The live API returns audio/mpeg for a webm upload. Echoing the input
        // would label MP3 bytes `audio/webm`; the blob is served to browsers
        // with its stored content type, so playback breaks with no error.
        fetchMock.mockResolvedValue(mockResponse(MP3_BYTES, 'audio/mpeg'));

        const result = await elevenLabsDenoiser.denoise({
            bytes: new Uint8Array([1, 2, 3]),
            mimeType: 'audio/webm',
        });

        expect(result.mimeType).toBe('audio/mpeg');
        expect(Array.from(result.bytes)).toEqual(Array.from(MP3_BYTES));
    });

    it('strips codec/charset parameters from the content type', async () => {
        // This value is stored as the blob content type and handed to browsers
        // verbatim, so it must be a bare media type.
        fetchMock.mockResolvedValue(mockResponse(MP3_BYTES, 'audio/mpeg; charset=binary'));
        const result = await elevenLabsDenoiser.denoise({ bytes: MP3_BYTES, mimeType: 'audio/wav' });
        expect(result.mimeType).toBe('audio/mpeg');
    });

    it('falls back to audio/mpeg when the header is missing', async () => {
        fetchMock.mockResolvedValue(mockResponse(MP3_BYTES, null));
        const result = await elevenLabsDenoiser.denoise({ bytes: MP3_BYTES, mimeType: 'audio/wav' });
        expect(result.mimeType).toBe('audio/mpeg');
    });

    it('ignores an application/json content type on a body that is audio', async () => {
        // The published docs claim this endpoint responds with JSON. If it ever
        // does label an audio body that way, storing it as JSON would break
        // playback — prefer the observed media type.
        fetchMock.mockResolvedValue(mockResponse(MP3_BYTES, 'application/json'));
        const result = await elevenLabsDenoiser.denoise({ bytes: MP3_BYTES, mimeType: 'audio/wav' });
        expect(result.mimeType).toBe('audio/mpeg');
    });

    it('throws on an empty body rather than storing silence', async () => {
        // A 200 with no body would content-address cleanly and replace playable
        // audio with an empty blob. Failing the stage is strictly better: the
        // original is untouched and the failure is visible on the view.
        fetchMock.mockResolvedValue(mockResponse(new Uint8Array(), 'audio/mpeg'));
        await expect(
            elevenLabsDenoiser.denoise({ bytes: MP3_BYTES, mimeType: 'audio/wav' }),
        ).rejects.toThrow(/empty body/);
    });

    it('throws with the status on a provider error', async () => {
        fetchMock.mockResolvedValue(new Response('unprocessable', { status: 422 }));
        await expect(
            elevenLabsDenoiser.denoise({ bytes: MP3_BYTES, mimeType: 'audio/wav' }),
        ).rejects.toThrow(/422/);
    });

    it('posts to the isolation endpoint with the audio field name', async () => {
        // `audio` here vs `file` for speech-to-text — an easy cross-wire.
        fetchMock.mockResolvedValue(mockResponse(MP3_BYTES, 'audio/mpeg'));
        await elevenLabsDenoiser.denoise({ bytes: MP3_BYTES, mimeType: 'audio/wav' });

        const [url, init] = fetchMock.mock.calls[0]!;
        expect(url).toContain('/audio-isolation');
        expect((init.body as FormData).has('audio')).toBe(true);
    });

    it('refuses audio over the 5-minute limit as an input rejection, without calling the API', async () => {
        await expect(
            elevenLabsDenoiser.denoise({
                bytes: MP3_BYTES,
                mimeType: 'audio/mp3',
                durationMs: 301_000,
            }),
        ).rejects.toBeInstanceOf(ProviderInputRejectedError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses audio over the 20MB limit as an input rejection, without calling the API', async () => {
        const largeBytes = new Uint8Array(21 * 1024 * 1024);
        await expect(
            elevenLabsDenoiser.denoise({
                bytes: largeBytes,
                mimeType: 'audio/mp3',
            }),
        ).rejects.toBeInstanceOf(ProviderInputRejectedError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a clip known to be under the 4.6 s minimum without calling the API', async () => {
        await expect(
            elevenLabsDenoiser.denoise({ bytes: new Uint8Array([1]), mimeType: 'audio/webm', durationMs: 1_100 }),
        ).rejects.toBeInstanceOf(ProviderInputRejectedError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('maps the API\'s audio_too_short rejection to ProviderInputRejectedError', async () => {
        fetchMock.mockResolvedValue(
            new Response('{"detail":{"type":"validation_error","code":"audio_too_short"}}', { status: 400 }),
        );

        await expect(
            elevenLabsDenoiser.denoise({ bytes: new Uint8Array([1]), mimeType: 'audio/webm' }),
        ).rejects.toBeInstanceOf(ProviderInputRejectedError);
    });

    it('leaves other 400s as provider errors', async () => {
        fetchMock.mockResolvedValue(new Response('{"detail":{"code":"invalid_file"}}', { status: 400 }));

        const err = await elevenLabsDenoiser
            .denoise({ bytes: new Uint8Array([1]), mimeType: 'audio/webm' })
            .catch((e: unknown) => e);
        expect(err).not.toBeInstanceOf(ProviderInputRejectedError);
        expect(String(err)).toMatch(/\(400\)/);
    });
});

