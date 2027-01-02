# Specs

Design specs and decision records for Antiphony. Each spec carries its own
**Status** line at the top; this index summarises it. Status here means:

- **implemented** — the design is in the tree and deployed; the spec is now the
  standing description or decision record.
- **partial** — some phases are built, the rest is still proposal. The spec says
  which.
- **proposal** — nothing (or almost nothing) is built yet.
- **archived** — kept for the record; do not read as a description of the tree.

When a spec's status changes, update its Status line and this table together.

| Spec | Summary | Status |
| :--- | :--- | :--- |
| [`api-versioning.md`](api-versioning.md) | Two version axes: the `/api/v1/` URL major and the `0.x` contract version in `OPENAPI_INFO`; what counts as breaking before 1.0. | implemented |
| [`assess-stage.md`](assess-stage.md) | A fifth, derived enrichment stage: typed judgements (speech quality, whether a reply answers its prompt, whether a recording is a to-do or a message) from Clef on Workers AI, stored as an assessment record. Phase 2, reading the audio itself, is a design. | partial |
| [`atproto-authority-model.md`](atproto-authority-model.md) | Who keeps each record: authority is custody, people are facets, orgs and tenants get minted DIDs, and a space record's author segment is its authority's DID (D1–D8). History in `archive/`. Replaced in part by `audio-service-and-groups.md`. | decided; partial; replaced in part |
| [`audio-service-and-groups.md`](audio-service-and-groups.md) | Antiphony becomes an audio service, not the canonical store; Bardcast tables and Vox Pop orgs become atmospheric groups; members author their own records, publishers keep outsiders', generated work belongs to the group. Decided 2026-11-01. Revised 2026-11-02: a group's host is its PDS, so group records can't live in Antiphony and audio-service mode, since built, is the critical path. Group host for prototyping: `opensocial.fyi` (2026-11-11). | decided; partial |
| [`audio-service-mode.md`](audio-service-mode.md) | Processing and serving audio whose record and blob live in another repo (a player's PDS, a group's repo on its group host, possibly in a private space): registration by URI and CID, fetching or pushing the blob, the index, deletion, derived records. Step 6 of `audio-service-and-groups.md`. Phases A, B and C approved and built 2026-11-02 (contracts 0.10.4 to 0.10.6); Phase C moved to the November 12 Spaces protocol and rechecked against the reference PDS 2026-11-14, not yet a running opensocial host. | partial |
| [`core-bff-boundary.md`](core-bff-boundary.md) | What belongs in the core versus a consuming app's BFF, the join contract between them, and where each removed route went. | implemented |
| [`core-surface.md`](core-surface.md) | The public API is posts and audio only; author identity is carried as opaque references, never hydrated profiles. | implemented |
| [`cross-repo-design.md`](cross-repo-design.md) | How Antiphony, Vox Pop and Bardcast fit together: REST for tenants and XRPC for the protocol, per-prompt reply spaces, the author segment, the Phase 3 plan, and shared code to move into Antiphony. §3.3's org reply spaces under the org's DID conflict with groups being on their own host (noted 2026-11-02). | decided; replaced in part |
| [`deletion.md`](deletion.md) | Deleting posts and their audio: hard delete with a content-free ledger, what happens to replies below a deleted post, shared-blob safety, author erasure. Contract 0.10.0. | implemented |
| [`did-plc-and-multi-did-tenancy.md`](did-plc-and-multi-did-tenancy.md) | `did:plc` tenant DIDs and more than one DID per tenant. Phase 1 (the pin validator accepts `did:plc`) and Phase 2 (the `/api/v1/dids` registry, and posts and spaces under a registered DID, contract 0.10.3) are built; minting is replaced. Phase 2 serves only DIDs whose documents name Antiphony, not opensocial groups (2026-11-02). | partial |
| [`docs-content-scope.md`](docs-content-scope.md) | Which content belongs on docs.antiphony.dev (protocol and infrastructure) and which belongs to apps built on it. | implemented |
| [`enrichment-pipeline.md`](enrichment-pipeline.md) | The four processing stages (denoise, trim, transcribe, waveform), their ordering, durable dispatch, and the provider seam. | implemented |
| [`enrichment-webhooks.md`](enrichment-webhooks.md) | Signed outbound webhooks to the tenant's BFF each time an enrichment stage settles. | implemented |
| [`mp3-rendition-stage.md`](mp3-rendition-stage.md) | `apps/audio-rendition` (ffmpeg on Cloud Run) and on-demand renditions via `GET /api/v1/audio?format=mp3`; also backs trim and waveform. | implemented |
| [`open-core-placement.md`](open-core-placement.md) | Antiphony as an open-core product: every feature open, including model swapping; the hosted service charges for premium processing minutes and storage; an empty proprietary list with operator-feature candidates. The open RNNoise denoiser is built. | partial |
| [`playback-signing-with-service-did.md`](playback-signing-with-service-did.md) | Playback URLs for spaced audio signed with the service DID's `#atproto` key (ES256) instead of the `ANTIPHONY_PLAYBACK_SECRET` HMAC; spaces depend on the service identity and `/health` reports it; key rotation; `getAudio` for tenants' own byte reads. Amends `spaces.md` Phase 2. | done |
| [`private-conversations.md`](private-conversations.md) | The asker and one answerer carrying on alone: a space for exactly two people, owned by the asker's side (Vox Pop: one per prompt per pair), a reply that may step into it, and thread reads that keep it apart. | proposal |
| [`processing-health.md`](processing-health.md) | `dev.antiphony.tenant.getProcessingHealth` and `redriveProcessing`: per-stage status counts, stuck and failed posts with stored failure reasons, and an operator redrive that needs no author. Contract 0.12.1. | implemented |
| [`processing-classes.md`](processing-classes.md) | A request names a billing class per stage (`standard` or `premium`), never a provider: `standard` keeps only standard providers, `premium` tries premium ones first. The tenant's profile is the permission; a class it cannot serve is a 400. `describeServer` lists the classes served. Contract 0.12.8. | implemented |
| [`processing-profiles.md`](processing-profiles.md) | Provider manifests (what each provider accepts), ordered provider lists that fall through only when a clip does not fit, `skipped` with a reason when none fits, and one DID-keyed processing profile replacing the eight `ANTIPHONY_APP_*` processing variables, whose `appId:value` parsing cannot express a DID tenant. Amends `provider-selection.md` §§ 2.3, 5 and 6.1. Decisions recorded 2026-12-18; the env-var profile is temporary. Phase 1 (manifests, ordered selection, `skipped` when nothing fits) and phase 2 (`ANTIPHONY_PROCESSING_PROFILES`) built 2026-12-18. | partial |
| [`provider-selection.md`](provider-selection.md) | Per-stage provider selection and a model-config convention for enrichment vendors. | implemented |
| [`rendition-on-containers.md`](rendition-on-containers.md) | `apps/audio-rendition` moves from Cloud Run to a Cloudflare Container behind core-api, with RNNoise in the same image; Cloud Run is the fallback until the cutover runbook (§ 3) is followed. | partial |
| [`service-auth.md`](service-auth.md) | Service-token bearer auth with asserted acting actors; signed service auth (`X-Antiphony-Service-Auth`) is verified but observation-only. | implemented (bearer); signed auth partial |
| [`spaces-beta-readiness.md`](spaces-beta-readiness.md) | Getting ready for the atproto Spaces public beta on 2026-12-01: what changes, the October 29 → November 12 protocol renames that older specs still use, the possible `at:space/` URI change, and the plan with dates. Step 1 (the protocol port) built 2026-11-14. | plan; partial |
| [`spaces.md`](spaces.md) | atproto spaces: data model and URIs (Phase 1) and the tenant API with signed playback (Phase 2) are built; the protocol surface (Phase 3) and Bardcast (Phase 4) are not. Revised 2026-10-11. | partial; replaced in part |
| [`tenancy-stats.md`](tenancy-stats.md) | `dev.antiphony.tenant.getStats` (and its twin `GET /api/v1/stats`): post counts for the calling tenancy, hosted and remote, as totals and fixed 24h and 7d windows, in one read. Built XRPC-first on Postgres, contract 0.10.8. | implemented |
| [`tenant-onboarding.md`](tenant-onboarding.md) | Runbook for connecting a new tenant: service token, app-DID pin, and verification. | implemented |
| [`transcript-hints-and-corrections.md`](transcript-hints-and-corrections.md) | Vocabulary hints for transcription (the post's text, a per-post list, a per-tenant list) passed to Whisper's `initial_prompt`, and author corrections of segment text with timings kept and the machine transcript never overwritten (`dev.antiphony.audio.correctTranscript`). Browser transcription considered and rejected. Step 1 (the post's text as Whisper's `initial_prompt`) built 2026-12-18. | partial |
| [`xrpc-and-atproto-lex-strategy.md`](xrpc-and-atproto-lex-strategy.md) | The `/xrpc` adapter (nineteen methods: seventeen `dev.antiphony.audio.*`, eight of them for remote posts, `dev.antiphony.tenant.getStats`, and `dev.antiphony.server.describeServer`) and upstream lexicon tooling as a CI oracle. XRPC-first at 1.0; see `xrpc-surface.md`. | partial |
| [`xrpc-surface.md`](xrpc-surface.md) | XRPC as Antiphony's whole API at 1.0, and built XRPC-first for new operations since 2026-11-11: the method inventory, auth tiers, errors, upload and playback, rollout, the open XRPC decisions (D-1 to D-14) and the wider strategy gaps. | proposal |

## Archive

Completed plans and point-in-time audits, kept for the reasoning behind
decisions rather than as descriptions of the current tree.

| Spec | Summary | Status |
| :--- | :--- | :--- |
| [`archive/atproto-authority-model-history.md`](archive/atproto-authority-model-history.md) | The authority model's evolution from 2026-07-03 to 2026-10-07: why Model B, why `did:web`, why not a PDS, why spaces were first deferred. | archived |
| [`archive/cloudflare-migration.md`](archive/cloudflare-migration.md) | Assessment of moving core-api from Cloud Run, Firestore and Firebase Storage to Workers, Neon, R2 and Queues. The migration has since happened. | archived |
| [`archive/docs-audit-2026-07-25.md`](archive/docs-audit-2026-07-25.md) | Audit of the public docs site against the code; every finding was fixed. | archived |
| [`archive/enrichment-pipeline-plan.md`](archive/enrichment-pipeline-plan.md) | Step-by-step execution record for the enrichment pipeline. | archived |
