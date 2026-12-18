/**
 * Errors a provider port may throw that mean something to SELECTION, as
 * opposed to an ordinary failure (specs/processing-profiles.md § 3).
 *
 * Every other error a port throws fails the stage, as it always has. These two
 * are the exceptions, and they are the whole vocabulary: one says "not this
 * provider, try the next", the other says "no provider could take it".
 */

/**
 * The provider refused this INPUT: too short, too long, too large, a format it
 * does not take. A property of the clip, so retrying the same provider can
 * never succeed — but another provider in the stage's list may accept it.
 *
 * Throw it only for refusals about the input. An outage, a bad key or a quota
 * error is NOT this: those must fail the stage visibly, never be routed round
 * to a different model without anyone noticing.
 */
export class ProviderInputRejectedError extends Error {
    constructor(
        readonly provider: string,
        readonly reason: string,
    ) {
        super(`${provider} rejected the input: ${reason}`);
        this.name = 'ProviderInputRejectedError';
    }
}

/**
 * No provider in the stage's list accepts this input. `AudioProcessingService`
 * settles the stage `skipped`, not `failed`: nothing went wrong, there is simply
 * nothing able to process this clip, and a redrive would end the same way.
 */
export class NoEligibleProviderError extends Error {
    constructor(
        readonly stage: string,
        /** One line per provider tried, `name: why`, in list order. */
        readonly reasons: readonly string[],
    ) {
        super(`no ${stage} provider accepts this input (${reasons.join('; ')})`);
        this.name = 'NoEligibleProviderError';
    }
}
