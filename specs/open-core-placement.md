# Open-core placement: what is open, and what the hosted service charges for

**Status:** partial, 2026-12-16. The open denoiser (§ 4.2) is built; the rest is proposal. It records where each Antiphony
feature sits now that Antiphony is its own open-core product, which
[Vox Pop](https://voxpop.audio) builds on as one tenant among others. The framework is Open Core
Ventures' (OCV's) buyer-based open core
([handbook](https://handbook.opencoreventures.com/startup-manual/fundamentals/buyer-based-open-core)):
features an individual developer wants are open, and features a manager or operator wants may be
proprietary.

## 1. The position in one paragraph

**Every feature Antiphony has today is open, and stays open.** That includes the audio
enhancement stages, and self-hosters can swap the model behind each one. What Antiphony charges for
is the **hosted service** at `api.antiphony.dev`, and only in proportion to what it costs to run:
**expensive processing** and **storage**. Running it yourself costs nothing beyond your own bill.
The proprietary list (§ 5) is empty today: it names the operator features that would belong there,
to be built only when someone asks for one.

Three rules follow:

1. **Nothing already published moves to a paid tier.** The repo is public under MIT. OCV's
   firmest rule, and plain good faith, is that features never move from free to paid. Any
   proprietary code comes from new work.
2. **The contract is always open.** Every lexicon, `@phonicfactory/antiphony-shared`, `@phonicfactory/antiphony-client` and
   `@phonicfactory/antiphony-capture-kit` stays MIT, including the methods of any proprietary feature. Only an
   implementation can be proprietary. Interoperability is the point of the protocol.
3. **The hosted service charges for cost, not for access.** A hosted tenant can call every method a
   self-hoster can call. The difference is who pays the vendor and the storage bill.

## 2. What actually costs money

This is the list of things that drive the bill, read from the code rather than guessed. Anything
not on it is cheap enough to fold into the base price.

| Cost driver | Where it runs | Scales with | Weight |
| :--- | :--- | :--- | :--- |
| **Denoise** (ElevenLabs `/audio-isolation`) | external API, `DENOISERS` in `apps/core-api/src/lib/provider-registry.ts` | audio minutes | **High.** Vendor-priced per minute, and the only denoiser in the registry |
| **Transcription, ElevenLabs Scribe** | external API | audio minutes | **High.** Vendor-priced |
| **Transcription, Whisper on Workers AI** | Cloudflare `AI` binding (the default when bound) | audio minutes | Low |
| **Trim, waveform, mp3 renditions** | `apps/audio-rendition` (ffmpeg on Cloud Run) | audio minutes; renditions also once per format | Low to moderate: plain compute |
| **Assess** (proposed, [`assess-stage.md`](assess-stage.md)) | Clef on Workers AI | posts | Low |
| **Reprocess / redrive** | any of the above, again | repeat runs | Whatever the stages cost |
| **Stored audio** | R2: the original, the processed (denoised and trimmed) variant, mp3 renditions | GB-months | **Grows without bound.** The only cost that keeps accruing after the work is done |
| **Playback and reads** | Worker requests and R2 reads; R2 charges no egress | requests | Low, unless a tenant goes viral |
| Postgres rows, queue messages, webhooks, DID and space registry | Neon, Queues, Worker | records | Negligible |

So the hosted service needs **two meters**: processed audio minutes, split into two classes, and
stored GB-months. A fair-use ceiling on reads covers the third case without a third meter.

## 3. Placement catalogue

Every feature that exists today. **Every row is open (MIT) and self-hostable.** The last column is
the only place a price can appear.

### Posts and audio

| Feature | Surface | Hosted: how it is charged |
| :--- | :--- | :--- |
| Audio upload (25 MB, seven formats) | `dev.antiphony.audio.uploadAudio` | Storage meter |
| Posts, threads, lists | `createPost`, `getPost`, `getPosts`, `getThread`, `listPosts` | Included |
| Playback URLs, signed for spaced audio | `getPlaybackUrl`, `getAudio` | Included, under the fair-use read ceiling |
| Remote posts (audio whose record and blob live on another PDS) | `registerPost`, `getRemotePost(s)`, `getRemoteThread`, `listRemotePosts`, `unregisterPost`, `recheckRemoteSpace` | Processing meter. Storage meter for derived variants only, because the original stays on the author's PDS |
| Deletion and author erasure | `deletePost`, `eraseAuthor` | **Always free.** Never meter the way out |
| Idempotency, rate limits | middleware | Included |

### Enhancement and enrichment

| Stage | Today's providers | Class on hosted |
| :--- | :--- | :--- |
| Trim (silence) | ffmpeg rendition service | **Standard** |
| Waveform peaks | ffmpeg rendition service | **Standard** |
| mp3 rendition | ffmpeg rendition service | **Standard** |
| Transcription, Whisper | Workers AI | **Standard** |
| Transcription, Scribe | ElevenLabs | **Premium** |
| Denoise / voice isolation | ElevenLabs | **Premium** (see § 4.2 for a standard-class denoiser) |
| Assess (proposed) | Clef on Workers AI | **Standard** |
| Reprocess on request | `reprocessPost`, `reprocessRemotePost` | Metered like a first run |
| Redrive after a failure | `dev.antiphony.tenant.redriveProcessing` | **Free.** A failed stage is our failure; the tenant should not pay twice for it |

**Standard** stages run on compute Antiphony controls and are cheap per minute: a generous hosted
allowance should cover a small app without a bill. **Premium** stages are vendor-priced and are
billed per minute from the first minute, or not at all if the tenant brings its own key (§ 4.3).

### Tenancy and operations

| Feature | Surface | Hosted |
| :--- | :--- | :--- |
| Tenant registration, app-DID pin | `dev.antiphony.tenant.register`, `getRegistration` | Included |
| Multi-DID tenancy | `registerDid`, `listDids`, `getDid`, `unregisterDid` | Included |
| Spaces | `dev.antiphony.space.putSpace`, `getSpace`, `deleteSpace` | Included |
| Enrichment webhooks | [`enrichment-webhooks.md`](enrichment-webhooks.md) | Included |
| Tenancy stats | `dev.antiphony.tenant.getStats` | Included |
| Processing health | `dev.antiphony.tenant.getProcessingHealth` | Included |
| Per-stage and per-tenant provider selection | [`provider-selection.md`](provider-selection.md) | Included. Choosing a premium provider moves that stage to the premium class |
| Server description | `dev.antiphony.server.describeServer` | Included |

`getStats`, processing health and per-tenant provider selection read as operator features under
OCV's test. They are already published under MIT, so rule 1 keeps them open.

## 4. Models: swapping them, and what that means for the hosted service

### 4.1 Self-hosted: already swappable

The per-stage registry already does this: `ANTIPHONY_TRANSCRIBER`, `ANTIPHONY_DENOISER`,
`ANTIPHONY_TRIMMER`, `ANTIPHONY_WAVEFORM` choose the provider; `WORKERS_AI_STT_MODEL` and
`ELEVENLABS_STT_MODEL` choose the model; the `ANTIPHONY_APP_*` maps pin either per tenant. Adding a
provider is an adapter and a registry entry, with no change to the contract (provider-selection
§ 7 is the worked example). What to do is document it as a feature, not only as configuration:
*bring your own model* belongs on the self-hosting page.

### 4.2 The gap: a denoiser that needs no vendor — built

Denoise was the one stage a self-hoster could not run without paying someone: `DENOISERS` held only
ElevenLabs and the stub. **Built 2026-12-16:** ffmpeg's `arnndn` filter (RNNoise) runs as
`POST /denoise` in `apps/audio-rendition`, on compute Antiphony already runs, and `DENOISERS` is
now ElevenLabs, `rnnoise`, stub. A deployment with a transcode backend and no ElevenLabs key gets
RNNoise without configuring anything; `ANTIPHONY_DENOISER=rnnoise` pins it where a key exists. The
model file is swappable (`ANTIPHONY_RNNOISE_MODEL`) and its name is recorded as `denoiseModel`
(`rnnoise/<stem>`). It shipped with the move of that service to Cloudflare Containers
([`rendition-on-containers.md`](rendition-on-containers.md)).

DeepFilterNet is the higher-quality option if RNNoise is not good enough. RNNoise is the hosted
service's **standard-class denoise**, leaving ElevenLabs isolation as the premium choice.

### 4.3 Hosted: three ways to pick a model

Provider choice is ops config today, deliberately, so that a tenant cannot run an expensive model
on the deployment's key (provider-selection § 6.1). Metering removes that reason without making it
a request field:

1. **Default:** standard-class providers, inside the allowance.
2. **Premium pin:** the tenant opts a stage into a premium provider and pays per minute.
   *Built per post 2026-12-22:* a request names a class per stage
   ([`processing-classes.md`](processing-classes.md)), within what the tenant's profile lists.
3. **Bring your own key:** the tenant supplies its own vendor key for a stage. Antiphony pays
   nothing to the vendor, so the stage is billed as standard. This needs a per-tenant secret store,
   which does not exist yet.

## 5. The proprietary list: empty, with candidates

OCV places governance and control in the proprietary tier. None of the features below exists. Each
belongs there **if it is built**, and none should be built ahead of a customer asking:

- **Audit log** of who read, wrote, reprocessed or erased what, per tenant and per DID.
- **Retention policies and legal hold:** automatic expiry per tenant or per space, and the
  override.
- **Data residency:** pinning a tenant's blobs and processing to a region.
- **Cross-tenant metering, quotas and chargeback** for an operator who resells a self-hosted
  Antiphony to their own tenants. The meters themselves (§ 2) stay open: a tenant has to be able
  to see its own usage.
- **An operator console** with SSO and roles over the tenant methods above.
- **Multi-region or high-availability deployment**, and the guarantees that go with it.

If one is built, it goes under `proprietary/` with its own `LICENSE` (OCV recommends its
source-available license, OCVSAL), and it is unlocked by an online check keyed on the tenant DID,
signed with the service auth Antiphony already has. No license files.

## 6. How this sits next to Vox Pop and a PDS

- **Vox Pop is a tenant.** It pays the hosted meters like anyone else. Its paid voice isolation
  (`audio.voice-isolation` in Vox Pop's `docs/features.yaml`) is a pass-through of a premium
  stage, which is the right shape: Vox Pop charges for the cost, not for the code.
- **Vox Pop's open features may depend only on open Antiphony features.** Nothing on the
  proprietary list may become something free Vox Pop needs.
- **An enterprise may buy all three, for different reasons:** Antiphony for audio infrastructure
  under its own apps, Vox Pop for the finished product, and a **PDS product** for hosting
  identities and data. Antiphony is not a PDS
  ([`audio-service-and-groups.md`](audio-service-and-groups.md)), so that product would be a third
  one, and it would be a natural home for a carrier's identity layer.

## 7. Decisions and open questions

Decided 2026-12-16 (Brad):

1. **Open source plus a managed service, not open core, for Antiphony.** Revenue is the hosted
   meters (§ 2). The § 5 list stays a list of candidates, and nothing is built for it ahead of a
   customer. This is the one place Antiphony departs from OCV's model, deliberately: OCV holds
   that an open-core company needs proprietary IP to sell, and Antiphony's answer is that it sells
   running the infrastructure, not the code.
2. **Bring your own key waits until a tenant asks** (§ 4.3, option 3). No per-tenant secret store
   until then.
3. **The open denoiser is RNNoise** through ffmpeg's `arnndn` filter (§ 4.2). DeepFilterNet only
   if RNNoise is not good enough in practice.
4. **The hosted allowance is not set yet;** it is set when billing is built.

Still open:

- **Storage of derived audio.** Mp3 renditions and waveforms can be derived again and are
  candidates for eviction under a storage budget. Canonical blobs are a different matter: they are
  addressed by CID, AT Protocol records point at them, and deleting one breaks every record that
  references it. Storage policy for canonical blobs needs its own decision, coupled to
  [`deletion.md`](deletion.md), before any of it is billed or evicted.
