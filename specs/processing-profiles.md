# Processing profiles: provider requirements, ordered providers, and one tenant config

**Status:** partial. Proposed and decided 2026-12-18 (§ 6). **Phase 1 built 2026-12-18** (§ 5):
manifests, ordered selection and `skipped` for a clip no provider accepts; it replaced the § 1.1
stopgap. **Phase 2 built 2026-12-18:** `ANTIPHONY_PROCESSING_PROFILES` and the translation of the
old variables. Phases 3 to 5 are proposal.
Amends [`provider-selection.md`](provider-selection.md): § 2.3 (an explicit choice never falls
through), § 5 ("No fallback chains") and § 6.1 (the `appId:value` env registries). Those sections
stay the record of why the current shape was chosen; this spec says what replaces it and why the
reasons changed.

## 1. Why

### 1.1 Selection cannot see whether a clip fits the provider it picked

On 2026-12-17 a 1.1 s phone reply failed denoise with ElevenLabs
`400 audio_too_short`: Voice Isolation refuses anything under 4.6 s. Short replies ("yes!", a
name, a laugh) are normal on Vox Pop, so this is an everyday input, and the failure is permanent:
redriving the same clip to the same provider fails the same way.

The registry chooses a provider **once per tenant**, before it has seen a clip. What each provider
can accept (minimum and maximum duration, maximum size, input formats) is written as constants
inside each adapter (`MAX_DENOISE_DURATION_MS`, `MAX_DENOISE_BYTES` in
`apps/core-api/src/adapters/outbound/elevenlabs/denoiser.ts`), where selection cannot read it. A clip
finds out it does not fit when the call fails.

**Stopgap (branch `claude/blissful-noether-09ms09`, 2026-12-18):** the ElevenLabs denoiser raises
`AudioTooShortForDenoiseError` for a known-short clip or for the API's own `audio_too_short`
rejection, and `withShortClipFallback` in `provider-registry.ts` sends those clips to RNNoise. It
works, but it is a fallback chain, which provider-selection § 5 rules out, and it is special-cased to
one provider and one error. § 3 replaces it with the general rule.

### 1.2 Per-tenant pins cannot name a DID tenant

`tenant-provider-config.ts` parses `appId:value` by splitting on the **first** colon. Since #279,
`originAppId` is the tenant's app DID (`did:web:did.voxpop.audio`; migration 0014 re-keyed the
tables). So `ANTIPHONY_APP_DENOISERS=did:web:did.voxpop.audio:rnnoise` is stored under the key
`did`, with value `web:did.voxpop.audio:rnnoise`. No lookup ever asks for `did`, so **every
per-tenant pin is silently ignored**, and nothing logs it: the entry is well-formed by the
parser's rule. Pins written with the old slug (`voxpop:...`) no longer match any tenant either.

Whether any pin is set in production is not visible from the repo; `wrangler.jsonc` sets none.

### 1.3 Eight variables, one format, no overview

Per-tenant processing is spread over `ANTIPHONY_APP_TRANSCRIBERS`, `_DENOISERS`, `_TRIMMERS`,
`_WAVEFORMS`, `_ASSESSORS`, `_STT_MODELS`, `_ASSESS_MODELS` and `_ASSESS_SETS`, plus a deployment
default per stage (`ANTIPHONY_TRANSCRIBER`, ...). Nothing shows a tenant's whole setup in one place,
and provider names are only checked when a post is processed.

These are the last `appId:value` variables the code reads. `ANTIPHONY_APP_TOKENS`, `_DIDS` and
`_WEBHOOK_URLS` survive only in comments (tenant auth is service-auth by DID, and webhooks moved to
`tenants.webhook_url`), so retiring these eight retires the format.

## 2. Two kinds of config

**What a provider can do** is a fact about the vendor and lives in
code; **which providers a tenant uses, in what order, with which model** is a choice and lives in
config.

### 2.1 Provider manifests (code)

Each registry entry gains a manifest, declared next to its adapter:

```ts
interface ProviderManifest {
    name: string;                       // 'elevenlabs', 'rnnoise', 'workers-ai', ...
    stage: ProcessingStage;
    /** open-core-placement § 4.3: what the hosted service bills this stage as. */
    class: 'standard' | 'premium';
    requires: {
        minDurationMs?: number;         // ElevenLabs isolation: 4_600
        maxDurationMs?: number;         // ElevenLabs isolation: 300_000
        maxBytes?: number;              // ElevenLabs isolation: 20 MiB
        mimeTypes?: readonly string[];  // absent = anything ffmpeg can decode
    };
    /** Absent = the provider has no model to choose (isolation, trim, waveform). */
    model?: { default: string; overridable: boolean };
}
```

The adapter keeps its own checks as a backstop, but reads the numbers from its manifest so the two
cannot drift. A test asserts every registry entry has a manifest, and that the documented limits
are the ones the adapter enforces.

### 2.2 Processing profile (config)

One profile per tenant, plus a deployment default, validated by a Zod schema in `packages/shared`:

```json
{
  "default": {
    "transcribe": { "providers": ["workers-ai"] },
    "denoise":    { "providers": ["elevenlabs", "rnnoise"] },
    "trim":       { "providers": ["service"] },
    "waveform":   { "providers": ["service"] },
    "assess":     { "providers": ["workers-ai"], "params": { "sets": ["quality"] } }
  },
  "tenants": {
    "did:web:did.voxpop.audio": {
      "transcribe": { "providers": ["workers-ai", "elevenlabs"], "model": "@cf/openai/whisper-large-v3-turbo" },
      "assess":     { "params": { "sets": ["quality", "relevance"] } }
    }
  }
}
```

- **Keys are DIDs**, as full JSON object keys, so § 1.2 cannot recur.
- **A tenant overrides per stage, field by field.** A stage the tenant omits takes the default
  entire; a field the tenant omits takes the default's field.
- **`model` applies to the first provider in the list whose manifest has an overridable model**,
  and is rejected at validation if none does (today's `acceptsModel` rule, provider-selection § 6.2).
  The model still never crosses the port: it is closed over at wiring time.
- **`params`** is stage-specific and typed per stage. `assess.sets` replaces
  `ANTIPHONY_APP_ASSESS_SETS`, and `transcribe.params.vocabulary` holds a tenant's transcription hints
  ([`transcript-hints-and-corrections.md`](transcript-hints-and-corrections.md) § 2.1).
- **Still ops config, never a request field.** provider-selection § 6.1's reason holds until
  metering exists (open-core-placement § 4.3). *Amended 2026-12-22:* a request may now name a
  billing class, which only narrows this list ([`processing-classes.md`](processing-classes.md)).

## 3. Selection per post: the first provider that fits

At wiring time a stage resolves to an **ordered list** (the profile's), filtered to providers that
are available on this deployment. At processing time, for each post:

1. **Eligibility.** Walk the list and take the first provider whose manifest admits the input:
   duration, size and mime type checked against `requires`. A constraint whose input fact is
   unknown (no duration) does not exclude the provider.
2. **Input rejected → next.** If the provider refuses the input itself, the adapter throws
   `ProviderInputRejectedError` (a new error type in `@antiphony/core/ports`, generalising
   `AudioTooShortForDenoiseError`), and selection tries the next provider. This covers clips whose
   duration was unknown in step 1.
3. **Any other error → the stage fails.** An outage, a bad key or a quota error settles `failed`
   exactly as today. Trying the next provider would hide an outage behind a quietly different
   model, which is provider-selection § 5's real concern, and it holds.
4. **Nothing fits → `skipped`, with a reason.** "No denoiser accepts a 1.1 s clip" is an honest
   absence, not a failure, and does not belong in the failed list.

The chain lives in composition (`core-api`), as a port implementation wrapping the list.
`AudioProcessingService` learns one thing: `NoEligibleProviderError` settles the stage `skipped`.

### 3.1 What this changes in provider-selection

- **§ 5 "No fallback chains"** becomes: no fallback on *failure*. Ordered lists fall through only on
  *ineligibility*.
- **§ 2.3 "An unavailable explicit request is a misconfiguration"** still holds for a provider
  that is unavailable on the deployment: it is logged at `error` and dropped from the list, and the
  rest of the list stands. A list that is empty after dropping leaves the stage unavailable, as
  today. (Decision 4 in § 6 asks whether to drop or refuse.)
- **§ 6.4 "no fallback to the deployment default"** still holds: a tenant's list replaces the
  default's list for that stage; it is not appended to it.

### 3.2 Recording what happened

- `denoiseModel` already records which denoiser ran (`rnnoise/lq`, `elevenlabs/audio-isolation`).
- A `skipped` stage gains a reason, stored like a failure reason in `ProcessingState.errors`
  but marked as a skip. This is visible on `getProcessingHealth`, so it changes the contract: a
  minor bump, and Vox Pop's admin Processing page shows the reason next to the stage.

## 4. Where the profile lives

| Option | For | Against |
| :--- | :--- | :--- |
| **A. One JSON env var, `ANTIPHONY_PROCESSING_PROFILES`** | Smallest change; reviewed and deployed like other config; works for self-hosters with no database writes | Still an env string; a long JSON value is awkward to edit in the dashboard |
| **B. A `processing_profile jsonb` column on `tenants`** | Next to the tenant it configures; changeable without a deploy | Needs an operator write path (an admin method or SQL), and a profile change is no longer reviewed |
| **C. Tenant-writable over XRPC** | Where premium pins and bring-your-own-key end up (open-core § 4.3) | A cost surface with no metering behind it yet |

**Decided: A now, and A is temporary.** The env-var profile is to be retired soon in favour of B;
moving to B is the first follow-up once § 5's phases 1 to 3 land, and should not wait for premium
pins. Keep the profile schema independent of where it is loaded from, so the move is a change of
loader, not of format. Under A, a value that does not
parse or fails validation stops the deployment (`assertRequiredConfig`), since a typo would
otherwise switch every tenant to defaults without a word. An unknown provider name in one tenant's
list is an `error` log and that entry dropped, scoped to the tenant (provider-selection § 6.4).

### 4.1 Migration from the eight variables

1. The loader translates the old variables into a profile when `ANTIPHONY_PROCESSING_PROFILES` is
   unset, and logs a deprecation warning naming each one. Slug keys (`voxpop`) are translated to
   the tenant's DID through `tenants`/`tenant_dids`; anything else is logged and dropped. This fixes
   § 1.2 for anyone still on the old variables.
2. Setting both the new and any old variable stops the deployment: two sources of truth for one
   choice is the mistake this spec exists to remove.
3. One release later, the old variables and `tenant-provider-config.ts` are deleted.

### 4.2 Preventing unavailable providers

Dropping a provider that is unavailable (decision 4) is a safety net, not the plan. A profile
should never name a provider the deployment cannot run, and when it does, the operator should find
out at deploy time, not from a post.

**Why a provider is unavailable.** Availability is a configuration check made before any call:

| Provider | Stages | Available when | How it ends up missing |
| :--- | :--- | :--- | :--- |
| `elevenlabs` | transcribe, denoise | `ELEVENLABS_API_KEY` secret is set | Never set on a new deployment or self-host; deleted or mistyped in `wrangler secret put` |
| `workers-ai` | transcribe, assess | The `AI` binding is bound | `ai` block missing from the Worker config; a self-host not on Workers; a test harness |
| `rnnoise`, `service` | denoise, trim, waveform | The container binding and its secrets, or `ANTIPHONY_RENDITION_SERVICE_URL` plus `SYSTEM_AUTH_TOKEN` | Container secrets unset (`containerBackendMissing()`); `SYSTEM_AUTH_TOKEN` unset |
| `stub` | all | Always | Never chosen unless named |

This is different from a provider that is **available but broken**: a revoked key, used-up
credits, a container that crashes. Those are only found by calling, fail the stage, and show on
`getProcessingHealth`. They are not dropped, by § 3 step 3.

**Prevention, in order of value:**

1. **Report the missing setting by name.** Every `available()` returns what is missing, the way
   `renditionServiceConfig()` already does (`missing: ['SYSTEM_AUTH_TOKEN']`). `/health` gains a
   `processing` block: per stage, the default list as resolved, and each dropped provider with the
   settings it lacks. `/health` is public, so for tenant profiles it reports only how many lists
   had a provider dropped; the detail per tenant goes on the authenticated `getProcessingHealth`,
   where Vox Pop's admin page shows it ("denoise: elevenlabs ✓, rnnoise ✗, transcode backend not
   configured").
2. **Fail the deploy.** The deploy workflow's smoke test already reads `/health`; it fails if any
   provider was dropped, in the default or in any tenant's list. A deploy that would drop a
   provider never goes green, so dropping at runtime is left for config changed after a deploy.
3. **Catch changes made outside a deploy.** Worker secrets can be changed with `wrangler secret`
   without running the workflow. The hourly cron (`17 * * * *`) re-runs the check and logs at
   `error` when a provider has become unavailable, and `/health` shows it. Alerting on that log
   is outside this spec.
4. **Probe keys (optional).** For "available but broken", the hourly cron could make one cheap
   authenticated call per vendor key (for ElevenLabs, a read of the account's subscription, which
   also shows remaining credit) and report the result in `/health`. Not proposed for phase 1.

## 5. Rollout

1. **Manifests and ordered selection**, with today's behaviour as the default profile, except
   denoise, which becomes `["elevenlabs", "rnnoise"]` where a transcode backend exists. Replaces
   the § 1.1 stopgap. No contract change.

   **Built 2026-12-18.** As built:
   - `ProviderInputRejectedError` and `NoEligibleProviderError` in
     `packages/core/ports/provider-errors.ts`; the service settles the second `skipped`, without
     a stored reason until phase 3.
   - Manifests on every registry entry and `runChain` in `apps/core-api/src/lib/provider-chain.ts`.
     Only ElevenLabs isolation declares limits (`ELEVENLABS_ISOLATION_REQUIRES`); no other provider
     has documented ones, so the rest declare none rather than guesses.
   - With no provider named, the list is every available non-stub provider in registry order. Its
     first entry is what the old scan chose, so the only change in behaviour is for clips the
     first provider cannot take. A named provider (tenant pin or deployment variable) is still a
     list of one, as § 3.1 keeps for now: ordered lists for pins arrive with the profile.
2. **`ANTIPHONY_PROCESSING_PROFILES`**, the loader, and the translation of the old variables.
   Operator docs (`apps/docs/src/content/docs/self-hosting/configuration.md` § Providers) rewritten
   around the profile.

   **Built 2026-12-18.** As built, with four differences from the text above:
   - **The schema lives in core-api** (`apps/core-api/src/lib/processing-profile.ts`), not
     `packages/shared`: it is core-api's own ops config, read by no client, and the shared package
     is the published wire contract.
   - **Slug keys are not translated to DIDs.** Translating needs the database, and the profile is
     read synchronously at wiring time. Instead the old per-tenant variables accept `did=value`
     (the form the operator docs already promised), keep `key:value` for compatibility, and drop
     any key that is not a DID with a warning saying to write it as `did=value`.
   - **A `model` on a stage with no models is refused at startup**, by the schema, rather than
     logged at selection.
   - **`transcribe.params.vocabulary`** arrived with step 2 of
     `transcript-hints-and-corrections.md` (2026-12-18): up to 50 terms of up to 64 characters,
     a tenant's list replacing the default's, like `providers`.

   The per-stage deployment variables (`ANTIPHONY_TRANSCRIBER` and friends) are translated too,
   into `default.<stage>.providers`, and count as old variables for the both-set check.
3. **Skip reasons** in `ProcessingState` and `getProcessingHealth` (contract minor bump), then Vox
   Pop's admin page reads them. With it, the availability reporting of § 4.2 items 1 to 3.
4. **Remove the old variables.**
5. **Move the profile to the `tenants` table** (§ 4, option B) and retire
   `ANTIPHONY_PROCESSING_PROFILES`.

## 6. Decisions

Recorded 2026-12-18.

1. **Where the profile lives: an env var for now (A), retired soon for the `tenants` table (B).**
   See § 4 and rollout step 5.
2. **No duration probe before selection, for now.** `embed.durationMs` is client-reported and
   optional; a probe would cost one ffmpeg pass per post, and § 3 step 2 already catches what a
   probe would. Open to revisit.
3. **Skip reasons are stored**, in `ProcessingState.errors` with a `kind` (`failed` or `skipped`),
   so `getProcessingHealth` has one list to read.
4. **An unavailable provider is dropped from a list**, with an `error` log, rather than making the
   list invalid. Dropping is the safety net; § 4.2 is how it is prevented from happening.
5. **Classes per request** (`denoise: 'premium'` instead of `true`, with a list per class in the
   profile) stay out of scope. The manifest's `class` field leaves room for them.
   *Lifted 2026-12-22* by [`processing-classes.md`](processing-classes.md), in a smaller shape: a
   request's `classes` filters and reorders the one list by manifest class, so the profile needs
   no list per class.
