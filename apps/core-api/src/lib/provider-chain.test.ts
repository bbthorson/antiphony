import { describe, it, expect, vi } from 'vitest';
import { NoEligibleProviderError, ProviderInputRejectedError } from '@antiphony/core/ports/provider-errors';
import type { Logger } from '@antiphony/core/ports/logger';
import { ineligibility, runChain, type ChainCandidate, type ProviderManifest } from './provider-chain.js';

/**
 * The ordered-selection rule (specs/processing-profiles.md § 3): fall through
 * only when a clip does not fit, never because a call failed.
 */

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

const SHORT_MIN: ProviderManifest = { class: 'premium', requires: { minDurationMs: 4_600 } };
const ANY: ProviderManifest = { class: 'standard', requires: {} };

type Port = (label: string) => Promise<string>;

function candidate(name: string, manifest: ProviderManifest, port: Port): ChainCandidate<Port> {
    return { name, manifest, port };
}

const run = (list: ChainCandidate<Port>[], durationMs?: number) =>
    runChain('denoise', list, { durationMs }, (port) => port('clip'), logger);

describe('ineligibility', () => {
    it('admits input that meets every requirement', () => {
        expect(
            ineligibility({ minDurationMs: 1_000, maxDurationMs: 5_000, maxBytes: 10, mimeTypes: ['audio/webm'] }, {
                durationMs: 2_000,
                bytes: 5,
                mimeType: 'audio/webm;codecs=opus',
            }),
        ).toBeUndefined();
    });

    it('names the requirement a clip misses', () => {
        expect(ineligibility({ minDurationMs: 4_600 }, { durationMs: 1_100 })).toBe('1.1s is under the 4.6s minimum');
        expect(ineligibility({ maxDurationMs: 300_000 }, { durationMs: 301_000 })).toMatch(/over the 300.0s maximum/);
        expect(ineligibility({ maxBytes: 10 }, { bytes: 11 })).toMatch(/over the 10-byte maximum/);
        expect(ineligibility({ mimeTypes: ['audio/webm'] }, { mimeType: 'audio/wav' })).toMatch(/not an accepted format/);
    });

    it('never excludes on a fact it does not have', () => {
        expect(ineligibility({ minDurationMs: 4_600, maxBytes: 10, mimeTypes: ['audio/webm'] }, {})).toBeUndefined();
    });
});

describe('runChain', () => {
    it('runs the first provider when the clip fits it', async () => {
        const second = vi.fn<Port>();
        const result = await run([candidate('a', SHORT_MIN, async () => 'from a'), candidate('b', ANY, second)], 10_000);

        expect(result).toBe('from a');
        expect(second).not.toHaveBeenCalled();
    });

    it('passes over a provider whose requirements the clip misses, without calling it', async () => {
        const first = vi.fn<Port>();
        const result = await run([candidate('a', SHORT_MIN, first), candidate('b', ANY, async () => 'from b')], 1_100);

        expect(result).toBe('from b');
        expect(first).not.toHaveBeenCalled();
    });

    it('falls through when a provider rejects the input itself', async () => {
        const result = await run(
            [
                candidate('a', ANY, async () => {
                    throw new ProviderInputRejectedError('a', 'too short');
                }),
                candidate('b', ANY, async () => 'from b'),
            ],
        );

        expect(result).toBe('from b');
    });

    it('does NOT fall through on any other error, so an outage stays visible', async () => {
        const second = vi.fn<Port>();
        await expect(
            run([
                candidate('a', ANY, async () => {
                    throw new Error('ElevenLabs /audio-isolation failed (401)');
                }),
                candidate('b', ANY, second),
            ]),
        ).rejects.toThrow(/\(401\)/);
        expect(second).not.toHaveBeenCalled();
    });

    it('reports every provider it passed over when none fits', async () => {
        const err = await run([candidate('a', SHORT_MIN, vi.fn<Port>())], 1_100).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(NoEligibleProviderError);
        expect((err as NoEligibleProviderError).reasons).toEqual(['a: 1.1s is under the 4.6s minimum']);
    });
});
