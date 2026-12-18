import {
    NoEligibleProviderError,
    ProviderInputRejectedError,
} from '@antiphony/core/ports/provider-errors';
import type { Logger } from '@antiphony/core/ports/logger';

/**
 * Provider manifests and ordered selection (specs/processing-profiles.md § 2.1
 * and § 3, phase 1).
 *
 * A manifest states what a provider accepts, so selection can skip a provider a
 * clip does not fit BEFORE calling it. Until this existed, those limits were
 * constants inside each adapter, invisible to selection, and a clip found out
 * it did not fit when the call failed: a 1.1 s reply failed ElevenLabs
 * isolation's 4.6 s minimum, permanently, on every redrive.
 */

/** What a provider accepts. Absent fields mean no limit is known. */
export interface ProviderRequirements {
    readonly minDurationMs?: number;
    readonly maxDurationMs?: number;
    readonly maxBytes?: number;
    /** Base mime types (no parameters). Absent: anything the provider decodes. */
    readonly mimeTypes?: readonly string[];
}

export interface ProviderManifest {
    /**
     * What the hosted service bills this stage as (open-core-placement § 4.3).
     * Recorded now so the profile can group by it later; selection ignores it.
     */
    readonly class: 'standard' | 'premium';
    readonly requires: ProviderRequirements;
}

/** The facts about an input that requirements are checked against. */
export interface InputFacts {
    readonly bytes?: number;
    readonly mimeType?: string;
    /** Client-reported (`embed.durationMs`), so often absent. */
    readonly durationMs?: number;
}

/**
 * Why `facts` do not meet `requires`, or undefined when they do.
 *
 * An unknown fact never excludes a provider: a clip with no recorded duration
 * is tried, and the provider's own refusal (`ProviderInputRejectedError`)
 * catches what this could not see.
 */
export function ineligibility(requires: ProviderRequirements, facts: InputFacts): string | undefined {
    const { durationMs, bytes, mimeType } = facts;
    if (durationMs !== undefined && requires.minDurationMs !== undefined && durationMs < requires.minDurationMs) {
        return `${seconds(durationMs)} is under the ${seconds(requires.minDurationMs)} minimum`;
    }
    if (durationMs !== undefined && requires.maxDurationMs !== undefined && durationMs > requires.maxDurationMs) {
        return `${seconds(durationMs)} is over the ${seconds(requires.maxDurationMs)} maximum`;
    }
    if (bytes !== undefined && requires.maxBytes !== undefined && bytes > requires.maxBytes) {
        return `${bytes} bytes is over the ${requires.maxBytes}-byte maximum`;
    }
    if (mimeType !== undefined && requires.mimeTypes !== undefined) {
        const base = mimeType.split(';')[0]!.trim().toLowerCase();
        if (!requires.mimeTypes.includes(base)) return `${base} is not an accepted format`;
    }
    return undefined;
}

function seconds(ms: number): string {
    return `${(ms / 1000).toFixed(1)}s`;
}

/** One provider in a stage's ordered list, already built. */
export interface ChainCandidate<T> {
    readonly name: string;
    readonly manifest: ProviderManifest;
    readonly port: T;
}

/**
 * Run a stage over an ordered list: the first provider whose manifest admits
 * the input is called. It falls through to the next provider only when
 *
 *   - the manifest rules the input out, or
 *   - the provider itself throws `ProviderInputRejectedError`.
 *
 * Any other error is rethrown and fails the stage. That is deliberate and is
 * what is left of provider-selection § 5's "no fallback chains": an outage, a
 * bad key or a quota error stays visible instead of being routed round to a
 * different model. When nothing fits, `NoEligibleProviderError` tells the
 * service to settle the stage `skipped`.
 */
export async function runChain<T, R>(
    stage: string,
    candidates: readonly ChainCandidate<T>[],
    facts: InputFacts,
    call: (port: T) => Promise<R>,
    logger: Logger,
): Promise<R> {
    const reasons: string[] = [];
    for (const candidate of candidates) {
        const why = ineligibility(candidate.manifest.requires, facts);
        if (why) {
            reasons.push(`${candidate.name}: ${why}`);
            continue;
        }
        try {
            const result = await call(candidate.port);
            if (reasons.length > 0) {
                // Worth a line: the provider that ran is not the first choice,
                // and `denoiseModel`/`model` provenance alone will not say why.
                logger.info({ stage, provider: candidate.name, passedOver: reasons }, '[provider-chain] ran a later provider');
            }
            return result;
        } catch (err) {
            if (!(err instanceof ProviderInputRejectedError)) throw err;
            reasons.push(`${candidate.name}: ${err.reason}`);
        }
    }
    throw new NoEligibleProviderError(stage, reasons);
}
