import { P256Keypair } from '@atproto/crypto';

/**
 * The `P256Keypair` for `ANTIPHONY_SERVICE_SIGNING_KEY`, imported once per
 * isolate and value.
 *
 * Everything that signs as this service (webhook bodies, signed playback URLs)
 * goes through here, so they share one import and one signature form: compact
 * 64-byte `r‖s`, low-S, over SHA-256, which is what atproto's verifiers expect.
 *
 * Keyed by the value rather than captured once, so a rotated secret is picked
 * up by the next call in a live isolate. The import is cached as a promise, so
 * concurrent first calls share it.
 */
let cached: { hex: string; keypair: Promise<P256Keypair> } | undefined;

export function serviceSigningKeypair(privateKeyHex: string): Promise<P256Keypair> {
    if (cached?.hex !== privateKeyHex) {
        const keypair = P256Keypair.import(privateKeyHex);
        // A rejected import must not stay cached: the next call retries it.
        keypair.catch(() => {
            if (cached?.keypair === keypair) cached = undefined;
        });
        cached = { hex: privateKeyHex, keypair };
    }
    return cached.keypair;
}
