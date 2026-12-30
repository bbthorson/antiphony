# Processing classes per request

**Status:** implemented 2026-12-22, contract 0.12.8. Lifts
[`processing-profiles.md`](processing-profiles.md) § 6 decision 5 ("classes per request stay out of
scope") and amends [`provider-selection.md`](provider-selection.md) § 6.1 ("ops config, never a
request field").

## 1. Why

Vox Pop decided to give its free plan noise removal on RNNoise and keep ElevenLabs isolation for
Creator Pro (Vox Pop `specs/open-core-placement.md`, decision 3). Antiphony could not serve that:
the provider list is chosen per deployment or per tenant, so one tenant got the same denoiser for
every post. The same is true of transcription (Whisper or Scribe).

What an app needs to say per post is not *which vendor* but *how much it is willing to pay for*:
the two billing classes the hosted service meters (`open-core-placement.md` § 2, § 4.3), which every
provider manifest already declares (`ProviderManifest.class`, processing-profiles § 2.1).

## 2. The request

`processingRequest` gains `classes`, one optional class per stage:

```json
{ "denoise": true, "transcribe": true, "classes": { "denoise": "standard" } }
```

- **Values:** `standard` or `premium`. A class names what the stage may be billed as, never a
  provider or a model. Provider names in a request would break model swapping, which is the point
  of self-hosting (`open-core-placement.md` § 4.1), and would put vendor names on the wire
  (provider-selection § 6.2).
- **A sibling of the stage flags**, like `transcribeHints`, because a lexicon cannot express
  "boolean or string". It names no stage: `classes` alone requests no work.
- **No class means today's behaviour**: the tenant's list as configured. `denoise: true` from an
  existing caller keeps getting exactly what it got, which matters because Vox Pop's production
  posts rely on it.
- **Kept with the post** in its processing state, because the work runs later from a queue and
  again on every reprocess or redrive. Omitted on a later request keeps the stored classes; sent,
  it replaces them wholesale (the same rule as `transcribeHints`).

## 3. What a class selects

A class filters the tenant's ordered list (processing-profiles § 3) by each provider's manifest
class:

| Requested | Providers run | Falls through on an ineligible clip to |
| :--- | :--- | :--- |
| none | the list as configured | the next provider in the list, of any class |
| `standard` | only the list's `standard` providers | the next `standard` provider |
| `premium` | the list's `premium` providers first, then its `standard` ones, each group in list order; the list must include a `premium` provider | the next provider: the remaining premium ones, then standard |

Moving premium providers to the front matters for a list that puts a standard provider first
(`["rnnoise", "elevenlabs"]`): without it, asking for premium would still run RNNoise on every
clip it accepts, which is every clip.

`premium` is a ceiling, not a guarantee: a clip no premium provider accepts (a 1.1 s reply under
ElevenLabs isolation's 4.6 s minimum) still falls through to a standard provider, as it does today.
Provenance (`denoiseModel`, the transcript's `model`) records what actually ran, and the meter
bills what ran, so a tenant is never billed above the class it asked for. `standard` is a hard
limit: a premium provider never runs.

### 3.1 Who may ask for premium

**The profile is the permission.** A tenant can request `premium` for a stage only when its
resolved list for that stage contains a premium provider, and only the operator writes that list.
So provider-selection § 6.1's objection, that a tenant could invoke an expensive model on the
deployment's key, still holds: a request can only narrow what the operator configured, never widen
it. No separate allowlist is needed. Billing (not built) will meter premium minutes; until then the
default profile decides, as it already does for `true`.

### 3.2 A class the tenant cannot serve: refused, not downgraded

When a stage is available to the tenant but its list has no provider of the requested class, the
request is **refused with a 400** (`ServiceError`, code `PROCESSING_CLASS_UNAVAILABLE`, details
naming the stage, the class asked for, and the classes available), before anything is written.
Quietly running the other class would deliver, and later bill, something other than what was asked
for.

A stage that is **unavailable** to the tenant settles `skipped`, as today, whatever class was asked
for: the class adds nothing to that case.

If the configuration changes between the request and the work (the operator drops the premium
provider), the filtered list is empty at processing time and the stage settles `skipped` with the
chain's reason, never runs the other class.

### 3.3 Every stage takes the field; two have a choice

| Stage | Standard | Premium |
| :--- | :--- | :--- |
| denoise | RNNoise (`rnnoise`) | ElevenLabs isolation (`elevenlabs`) |
| transcribe | Whisper on Workers AI (`workers-ai`) | ElevenLabs Scribe (`elevenlabs`) |
| trim, waveform | ffmpeg (`service`) | none |
| assess | Clef on Workers AI (`workers-ai`) | none |

The shape is the same for every stage so a later premium trim, or a third class, is a registry
entry and not a contract change. Today `premium` on trim, waveform or assess is refused by § 3.2.

## 4. Discovery

`dev.antiphony.server.describeServer` gains `processing`: for each stage, the classes the
**deployment default** profile can serve (`{ "denoise": ["premium", "standard"], "trim":
["standard"], ... }`). It is public and unauthenticated, so it cannot describe a tenant's override;
a tenant whose override differs learns it from the 400 in § 3.2, which names what is available.
A stage the deployment cannot run is absent.

## 5. Implementation

- **Contract.** `ProcessingClassSchema` and `ProcessingClassesSchema` in
  `packages/shared/types/processing.ts`; `classes` on `ProcessingRequestSchema` and the persisted
  `ResolvedProcessingSchema`; `#processingClasses` in `lexicons/dev/antiphony/audio/defs.json`;
  `processing` on `describeServer`. Contract 0.12.8, `@phonicfactory/antiphony-shared` 0.20.2. Additive, so a
  patch.
- **Ports.** Each stage's input in `@antiphony/core/ports` gains `processingClass?`. A billing
  class is not a vendor concept, so the provider policy holds. `AudioProcessingService` passes the
  stored class on every call.
- **Selection.** `provider-registry.ts` orders the stage's list for the class before `runChain`:
  `standard` keeps only standard providers, `premium` moves premium providers to the front, and no
  class leaves the list as configured.
  `stageClasses(stage, originAppId)` reports the classes a tenant's list holds, for § 3.2 and § 4.
- **Refusal.** `resolveInitialProcessing` checks each requested class against `stageClasses` and
  throws the 400 of § 3.2; every caller (XRPC `createPost` and `reprocessPost`, remote-post
  registration and reprocess) already renders a `ServiceError`.
