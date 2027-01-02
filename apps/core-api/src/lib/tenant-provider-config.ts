import { isQuestionSetName } from '@antiphony/core/assess/question-sets';
import { logger } from './logger.js';

/**
 * DEPRECATED: the variables `ANTIPHONY_PROCESSING_PROFILES` replaces, read only
 * to translate them into a profile while deployments move over
 * (specs/processing-profiles.md § 4.1). Deleted one release after the profile
 * ships (rollout step 4); nothing but `processing-profile.ts` reads this.
 *
 * Two kinds of variable:
 *
 *   - **Per-stage deployment defaults** — `ANTIPHONY_TRANSCRIBER=elevenlabs`.
 *     Translated to `default.<stage>.providers = [value]`.
 *   - **Per-tenant registries** — `ANTIPHONY_APP_DENOISERS` and friends, comma-
 *     separated `key=value` or `key:value` pairs. Translated to
 *     `tenants[key].<stage>`.
 *
 * ## The DID problem, and the fix that is possible here
 *
 * The per-tenant variables split each pair on its FIRST colon. Tenants have
 * been keyed by DID since #279, so `did:web:did.voxpop.audio:rnnoise` was
 * stored under the key `did` and matched no tenant, with no log. Splitting on
 * the last colon instead is not safe: model ids may contain colons
 * (`@cf/openai/whisper:v1`). So a pair containing `=` splits on the first `=`
 * (a DID never contains one), which is the `did=value` form the operator docs
 * already promised; a pair without one keeps the old first-colon rule.
 *
 * Keys that are not DIDs (`voxpop`, the pre-#279 slug) can never match a
 * tenant. They are dropped with a warning naming them, rather than translated:
 * translating a slug needs the database, and this is read synchronously at
 * wiring time.
 */

/** Per-stage deployment defaults, by profile stage. */
const DEPLOYMENT_PROVIDER_VARS = {
    transcribe: 'ANTIPHONY_TRANSCRIBER',
    denoise: 'ANTIPHONY_DENOISER',
    trim: 'ANTIPHONY_TRIMMER',
    waveform: 'ANTIPHONY_WAVEFORM',
    assess: 'ANTIPHONY_ASSESSOR',
} as const;

/** Per-tenant provider choice, by profile stage. */
const TENANT_PROVIDER_VARS = {
    transcribe: 'ANTIPHONY_APP_TRANSCRIBERS',
    denoise: 'ANTIPHONY_APP_DENOISERS',
    trim: 'ANTIPHONY_APP_TRIMMERS',
    waveform: 'ANTIPHONY_APP_WAVEFORMS',
    assess: 'ANTIPHONY_APP_ASSESSORS',
} as const;

/** Per-tenant model choice; only stages whose providers have a model. */
const TENANT_MODEL_VARS = {
    transcribe: 'ANTIPHONY_APP_STT_MODELS',
    assess: 'ANTIPHONY_APP_ASSESS_MODELS',
} as const;

/** Per-tenant assess question sets, `key=set+set`. */
const TENANT_ASSESS_SETS_VAR = 'ANTIPHONY_APP_ASSESS_SETS';

type Stage = keyof typeof DEPLOYMENT_PROVIDER_VARS;

/** Every variable the profile replaces, in a fixed order. */
const ALL_LEGACY_VARS: readonly string[] = [
    ...Object.values(DEPLOYMENT_PROVIDER_VARS),
    ...Object.values(TENANT_PROVIDER_VARS),
    ...Object.values(TENANT_MODEL_VARS),
    TENANT_ASSESS_SETS_VAR,
];

/** The replaced variables that are set (non-blank) in `env`. */
export function legacyProfileSources(env: NodeJS.ProcessEnv): string[] {
    return ALL_LEGACY_VARS.filter((name) => !!env[name]?.trim());
}

/** The same rules the profile schema enforces, so a translated profile always validates. */
const PROVIDER_NAME = /^[a-z0-9-]{1,32}$/;
const TENANT_DID = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/;
const MAX_MODEL_CHARS = 200;

/** A stage's translated settings: the profile's stage shape, as plain data. */
interface LegacyStage {
    providers?: string[];
    model?: string;
    params?: { sets: string[] };
}

/** A translated profile: plain data in the profile's shape, validated by its loader. */
export interface LegacyProfile {
    default?: Partial<Record<Stage, LegacyStage>>;
    tenants?: Record<string, Partial<Record<Stage, LegacyStage>>>;
}

/**
 * Translate the old variables into a profile. Lenient per entry, like the
 * parser it replaces: a bad entry is logged and dropped, never the whole
 * variable, and what is kept always satisfies the profile schema.
 */
export function readLegacyProfile(env: NodeJS.ProcessEnv): LegacyProfile {
    const defaults: Partial<Record<Stage, LegacyStage>> = {};
    const tenants: Record<string, Partial<Record<Stage, LegacyStage>>> = {};
    const tenantStage = (did: string, stage: Stage): LegacyStage => {
        const entry = (tenants[did] ??= {});
        return (entry[stage] ??= {});
    };

    for (const [stage, name] of entries(DEPLOYMENT_PROVIDER_VARS)) {
        const value = env[name]?.trim().toLowerCase();
        if (!value) continue;
        if (PROVIDER_NAME.test(value)) defaults[stage] = { providers: [value] };
        else logger.error({ variable: name }, '[tenant-provider-config] invalid provider name; ignoring');
    }

    for (const [stage, name] of entries(TENANT_PROVIDER_VARS)) {
        for (const [did, value] of tenantPairs(env, name)) {
            const provider = value.toLowerCase();
            if (PROVIDER_NAME.test(provider)) tenantStage(did, stage).providers = [provider];
            else logger.error({ variable: name, tenant: did }, '[tenant-provider-config] invalid provider name; ignoring');
        }
    }

    for (const [stage, name] of entries(TENANT_MODEL_VARS)) {
        for (const [did, value] of tenantPairs(env, name)) {
            if (value.length <= MAX_MODEL_CHARS) tenantStage(did, stage).model = value;
            else logger.error({ variable: name, tenant: did }, '[tenant-provider-config] model id too long; ignoring');
        }
    }

    for (const [did, value] of tenantPairs(env, TENANT_ASSESS_SETS_VAR)) {
        const sets = value
            .split('+')
            .map((set) => set.trim().toLowerCase())
            .filter((set) => {
                if (isQuestionSetName(set)) return true;
                if (set) {
                    logger.error(
                        { variable: TENANT_ASSESS_SETS_VAR, tenant: did, set: set.slice(0, 32) },
                        '[tenant-provider-config] unknown question set; ignoring',
                    );
                }
                return false;
            })
            .slice(0, 8);
        if (sets.length > 0) tenantStage(did, 'assess').params = { sets };
    }

    return {
        ...(Object.keys(defaults).length > 0 ? { default: defaults } : {}),
        ...(Object.keys(tenants).length > 0 ? { tenants } : {}),
    };
}

/** `Object.entries` keeping the key type. */
function entries<K extends string, V>(record: Record<K, V>): [K, V][] {
    return Object.entries(record) as [K, V][];
}

/**
 * The `[did, value]` pairs of one per-tenant variable. Splits on the first `=`
 * when the entry has one, else on the first `:` (see the module comment).
 * Keys that are not DIDs are reported and dropped: they match no tenant.
 */
function tenantPairs(env: NodeJS.ProcessEnv, varName: string): [string, string][] {
    const raw = env[varName];
    if (!raw?.trim()) return [];
    const pairs: [string, string][] = [];
    for (const entry of raw.split(',')) {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf('=');
        const sep = eq > 0 ? eq : trimmed.indexOf(':');
        const key = sep > 0 ? trimmed.slice(0, sep).trim() : '';
        const value = sep > 0 ? trimmed.slice(sep + 1).trim() : '';
        if (!key || !value) {
            logger.error({ entry: trimmed.slice(0, 24) }, `[tenant-provider-config] malformed ${varName} entry; ignoring`);
            continue;
        }
        if (!TENANT_DID.test(key) || key.length > 2048) {
            logger.warn(
                { variable: varName, key: key.slice(0, 64) },
                '[tenant-provider-config] key is not a DID, so it matches no tenant (tenants are DIDs); write it as did=value',
            );
            continue;
        }
        pairs.push([key, value]);
    }
    return pairs;
}
