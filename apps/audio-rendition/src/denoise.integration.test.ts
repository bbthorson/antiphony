import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * The real thing: ffmpeg's `arnndn` over real audio, with the real model file.
 *
 * The unit tests mock ffmpeg, so they cannot catch the failure that matters most
 * here — an ffmpeg build without `arnndn`, or a model file it cannot parse. The
 * Dockerfile asserts both at build time; this runs the same check wherever a
 * developer has ffmpeg and a model (`ANTIPHONY_RNNOISE_MODEL`), and skips
 * otherwise rather than fail a machine that has neither.
 */

const model = process.env.ANTIPHONY_RNNOISE_MODEL?.trim() || '/opt/rnnoise/lq.rnnn';

function ffmpegHasArnndn(): boolean {
    try {
        return execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' }).includes('arnndn');
    } catch {
        return false;
    }
}

const runnable = existsSync(model) && ffmpegHasArnndn();

describe.skipIf(!runnable)('denoise (real ffmpeg)', () => {
    it('cleans a noisy 8 kHz recording into playable Opus/WebM', async () => {
        const { denoise } = await import('./stages.js');
        // Two seconds of a tone under white noise, as 8 kHz WAV: phone-quality
        // input, so the resample to RNNoise's 48 kHz is exercised too.
        const wav = execFileSync('ffmpeg', [
            '-hide_banner', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2:sample_rate=8000',
            '-f', 'lavfi', '-i', 'anoisesrc=d=2:a=0.05:r=8000',
            '-filter_complex', 'amix=inputs=2', '-ac', '1', '-f', 'wav', 'pipe:1',
        ]);

        const result = await denoise(new Uint8Array(wav));

        expect(result.mimeType).toBe('audio/webm');
        expect(result.bytes.length).toBeGreaterThan(0);
        // WebM starts with the EBML magic number.
        expect([...result.bytes.subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
    });
});
