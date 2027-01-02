import { z } from 'zod';
import { ASSESS_QUESTION_SETS, isQuestionSetName } from '@antiphony/core/assess/question-sets';
import { TranscribeHintsSchema } from 'shared/types/processing';
import { logger } from './logger.js';
import { legacyProfileSources, readLegacyProfile } from './tenant-provider-config.js';

/**
 * The processing profile: which providers each stage tries, in what order,
 * with which model, per tenant (specs/processing-profiles.md § 2.2, phase 2).
 *
 * One JSON value, `ANTIPHONY_PROCESSING_PROFILES`, replaces the per-tenant
 * `ANTIPHONY_APP_*` processing variables and the per-stage deployment defaults
 * (`ANTIPHONY_TRANSCRIBER` and friends):
 *
 *     {
 *       "default": { "denoise": { "providers": ["elevenlabs", "rnnoise"] } },
 *       "tenants": {
 *         "did:web:did.voxpop.audio": {
 *           "transcribe": { "model": "@cf/openai/whisper-large-v3-turbo" },
 *           "assess": { "params": { "sets": ["quality", "relevance"] } }
 *         }
 *       }
 *     }
 *
 * ## Why JSON, keyed by DID
 *
 * Tenants are identified by their app DID since #279, and a DID contains
 * colons. The old `appId:value` variables split each entry on its first colon,
 * so a DID-keyed entry was stored under the key `did` and never matched a
 * tenant, silently. A JSON object key holds a DID whole.
 *
 * ## Temporary home
 *
 * An env var is where this lives for now; it moves to the `tenants` table
 * (spec § 4, rollout step 5). The schema below is the format either way, so
 * that move is a new loader, not a new format.
 *
 * ## Still ops config
 *
 * Nothing here is reachable from a request: a tenant cannot name a provider or
 * a model, so it cannot run an expensive model on the deployment's key
 * (provider-selection § 6.1).
 */

export const PROFILE_VAR = 'ANTIPHONY_PROCESSING_PROFILES';

/** A registry name (`workers-ai`, `rnnoise`). Whether it EXISTS is the registry's call. */
const ProviderNameSchema = z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(32)
    .regex(/^[a-z0-9-]+$/, 'provider names are lowercase letters, digits and dashes');

/** An ordered list: the first provider a clip fits runs (spec § 3). */
const ProvidersSchema = z.array(ProviderNameSchema).min(1).max(8);

/** A provider model id. Deliberately not checked against a list: see `resolveModel`. */
const ModelSchema = z.string().trim().min(1).max(200);

/** Stages whose providers have no model to choose: denoise, trim, waveform. */
const PlainStageSchema = z.strictObject({ providers: ProvidersSchema.optional() });

const TranscribeStageSchema = z.strictObject({
    providers: ProvidersSchema.optional(),
    model: ModelSchema.optional(),
    params: z
        .strictObject({
            /**
             * Words every post from this tenant may contain (a network's show
             * names), sent as transcription hints after the post's own
             * (specs/transcript-hints-and-corrections.md § 2.1, source 3).
             */
            vocabulary: TranscribeHintsSchema.min(1),
        })
        .optional(),
});

const AssessStageSchema = z.strictObject({
    providers: ProvidersSchema.optional(),
    model: ModelSchema.optional(),
    params: z
        .strictObject({
            /**
             * Named question sets (`quality`, `relevance`, `intent`), replacing
             * `ANTIPHONY_APP_ASSESS_SETS`. An unknown name is refused: ignoring
             * it would quietly run `quality` instead of what was asked for.
             */
            sets: z
                .array(
                    z.string().trim().toLowerCase().refine(isQuestionSetName, {
                        message: `question sets are ${Object.keys(ASSESS_QUESTION_SETS).join(', ')}`,
                    }),
                )
                .min(1)
                .max(8),
        })
        .optional(),
});

const StageProfileSchema = z.strictObject({
    transcribe: TranscribeStageSchema.optional(),
    denoise: PlainStageSchema.optional(),
    trim: PlainStageSchema.optional(),
    waveform: PlainStageSchema.optional(),
    assess: AssessStageSchema.optional(),
});
export type StageProfile = z.infer<typeof StageProfileSchema>;

/** `did:<method>:<id>`, the shape `originAppId` has had since #279. */
const TENANT_DID = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/;

export const ProcessingProfilesSchema = z
    .strictObject({
        default: StageProfileSchema.optional(),
        tenants: z.record(z.string().max(2048), StageProfileSchema).optional(),
    })
    // Checked here rather than as the record's key schema, because Zod reports
    // a bad record key only as "Invalid key in record", which does not tell an
    // operator that `voxpop` needs to be its DID.
    .superRefine((profiles, ctx) => {
        for (const key of Object.keys(profiles.tenants ?? {})) {
            if (!TENANT_DID.test(key)) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['tenants', key],
                    message: 'tenant keys are DIDs (did:method:id), the tenant\'s originAppId',
                });
            }
        }
    });
export type ProcessingProfiles = z.infer<typeof ProcessingProfilesSchema>;

export type ProfileStage = keyof StageProfile;

/** One stage's settings for one tenant, after the tenant's overrides are applied. */
export interface ResolvedStage {
    readonly providers?: readonly string[];
    readonly model?: string;
    readonly sets?: readonly string[];
    /** `transcribe.params.vocabulary`: the tenant's list REPLACES the default's, like `providers`. */
    readonly vocabulary?: readonly string[];
    /** Where `providers` came from, for log lines: which layer named them. */
    readonly source: string;
}

/**
 * Parse and validate a profile value. Throws with every issue listed: a
 * profile that does not parse must stop the deployment, because the
 * alternative (every tenant quietly on defaults) is the silent failure this
 * replaces.
 */
export function parseProcessingProfiles(raw: string): ProcessingProfiles {
    let json: unknown;
    try {
        json = JSON.parse(raw);
    } catch (err) {
        throw new Error(`[processing-profile] ${PROFILE_VAR} is not valid JSON: ${(err as Error).message}`, {
            cause: err,
        });
    }
    const parsed = ProcessingProfilesSchema.safeParse(json);
    if (!parsed.success) {
        const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
        throw new Error(`[processing-profile] ${PROFILE_VAR} is invalid: ${issues.join('; ')}`);
    }
    return parsed.data;
}

/**
 * Startup check, called from `assertRequiredConfig`. Refuses to start when the
 * profile does not parse, or when it is set alongside any of the variables it
 * replaces: two sources of truth for one choice is the mistake it removes.
 */
export function assertProcessingProfileConfig(env: NodeJS.ProcessEnv = process.env): void {
    const raw = env[PROFILE_VAR]?.trim();
    if (!raw) return;
    parseProcessingProfiles(raw);
    const legacy = legacyProfileSources(env);
    if (legacy.length > 0) {
        throw new Error(
            `[processing-profile] ${PROFILE_VAR} is set, and so are the variables it replaces: ${legacy.join(', ')}. ` +
                `Move their settings into ${PROFILE_VAR} and unset them.`,
        );
    }
}

/** Cached on the raw value, so a changed env (tests) re-parses. */
let cache: { raw: string | undefined; legacyKey: string; profiles: ProcessingProfiles } | undefined;

/**
 * The deployment's profile: `ANTIPHONY_PROCESSING_PROFILES` when set, else one
 * translated from the old variables (with a deprecation warning per variable,
 * logged once), else empty.
 */
function processingProfiles(): ProcessingProfiles {
    const raw = process.env[PROFILE_VAR]?.trim() || undefined;
    const legacyKey = raw ? '' : legacyProfileSources(process.env).map((name) => `${name}=${process.env[name]}`).join('\n');
    if (cache && cache.raw === raw && cache.legacyKey === legacyKey) return cache.profiles;

    let profiles: ProcessingProfiles;
    if (raw) {
        profiles = parseProcessingProfiles(raw);
    } else {
        // The translator keeps only entries that satisfy this schema, so a
        // failure here is a bug in the translator, not in the operator's
        // config, and is thrown rather than papered over.
        const translated = ProcessingProfilesSchema.safeParse(readLegacyProfile(process.env));
        if (!translated.success) {
            throw new Error(`[processing-profile] translated legacy profile is invalid: ${translated.error.message}`);
        }
        profiles = translated.data;
        const sources = legacyProfileSources(process.env);
        if (sources.length > 0) {
            logger.warn(
                { variables: sources, replacement: PROFILE_VAR },
                '[processing-profile] deprecated processing variables in use; move them into the profile',
            );
        }
    }
    cache = { raw, legacyKey, profiles };
    return profiles;
}

/**
 * One stage's settings for a tenant: the default's, with the tenant's fields
 * laid over them one by one. A tenant that sets only `model` keeps the
 * default's providers; a tenant `providers` list REPLACES the default's, never
 * appends to it (provider-selection § 6.4: a pin is not quietly extended).
 */
export function resolveStage(stage: ProfileStage, originAppId?: string): ResolvedStage {
    const profiles = processingProfiles();
    const base = profiles.default?.[stage];
    const tenant = originAppId ? profiles.tenants?.[originAppId]?.[stage] : undefined;

    const providers = tenant?.providers ?? base?.providers;
    const source = tenant?.providers
        ? `${PROFILE_VAR}.tenants["${originAppId}"].${stage}`
        : `${PROFILE_VAR}.default.${stage}`;
    const model = modelOf(tenant) ?? modelOf(base);
    const sets = setsOf(tenant) ?? setsOf(base);
    const vocabulary = vocabularyOf(tenant) ?? vocabularyOf(base);

    return {
        source,
        ...(providers ? { providers } : {}),
        ...(model ? { model } : {}),
        ...(sets ? { sets } : {}),
        ...(vocabulary ? { vocabulary } : {}),
    };
}

type AnyStage = NonNullable<StageProfile[ProfileStage]>;

function modelOf(stage: AnyStage | undefined): string | undefined {
    return stage && 'model' in stage ? stage.model : undefined;
}

function setsOf(stage: AnyStage | undefined): readonly string[] | undefined {
    return stage && 'params' in stage && stage.params && 'sets' in stage.params ? stage.params.sets : undefined;
}

function vocabularyOf(stage: AnyStage | undefined): readonly string[] | undefined {
    return stage && 'params' in stage && stage.params && 'vocabulary' in stage.params
        ? stage.params.vocabulary
        : undefined;
}
