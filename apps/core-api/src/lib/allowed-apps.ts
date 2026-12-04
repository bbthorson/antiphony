import { isValidDid } from '@atproto/syntax';
import { logger } from './logger.js';

/**
 * Allowlist of application DIDs permitted to register and call this Antiphony
 * deployment (`ANTIPHONY_ALLOWED_APP_DIDS`, comma-separated DIDs).
 *
 * Parsed lazily and cached on the raw env string so the hot path pays no
 * re-parse while env changes in tests take effect immediately.
 */

let cachedRaw: string | undefined;
let cachedDids: Set<string> | null = null;

export function parseAllowedAppDids(
    raw: string | undefined = process.env.ANTIPHONY_ALLOWED_APP_DIDS,
): Set<string> {
    if (raw === cachedRaw && cachedDids !== null) return cachedDids;
    cachedRaw = raw;
    const set = new Set<string>();
    if (raw && raw.trim()) {
        for (const entry of raw.split(',')) {
            const did = entry.trim();
            if (!did) continue;
            if (!isValidDid(did)) {
                logger.error({ did: did.slice(0, 40) }, '[allowed-apps] invalid DID in ANTIPHONY_ALLOWED_APP_DIDS; ignoring');
                continue;
            }
            set.add(did);
        }
    }
    cachedDids = set;
    return set;
}

export function isAllowedAppDid(
    did: string,
    raw: string | undefined = process.env.ANTIPHONY_ALLOWED_APP_DIDS,
): boolean {
    return parseAllowedAppDids(raw).has(did);
}
