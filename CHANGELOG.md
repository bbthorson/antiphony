# Changelog

All notable changes to the Antiphony Core API contract are documented here.

Versions track the **API contract** (OpenAPI `info.version`), not package
releases — see [`specs/api-versioning.md`](./specs/api-versioning.md). The URL
major (`/api/v1/`) is unchanged; these are in-place `0.x` revisions.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/).

## [0.12.13] — 2027-01-02

### Added

- **Operator:** a third `assess` question set, `intent`, for `assess.params.sets` in
  `ANTIPHONY_PROCESSING_PROFILES`: `intent.todo` (something still needs to be done) and
  `intent.addressed` (the speaker is talking to a particular person or group). Both are yes/no and
  independent. It arrives in the existing `embed.assessment`, with no new fields.

### Changed

- **Operator:** an unknown question set name in `ANTIPHONY_PROCESSING_PROFILES` stops the
  deployment. It used to be ignored, which ran `quality` instead.

### Fixed

- **`assess` settled `failed` for every post that asked a yes/no or score question**, which is every
  built-in set: the adapter did not read the answer shapes Clef returns. Posts that failed this way
  can be run again with `dev.antiphony.tenant.redriveProcessing`.
- A failed `assess` call no longer stores or logs the provider's own message, which could quote the
  transcript. It keeps the provider's error code.

A fix and an operator option, so patch.

## [0.12.12] — 2027-01-01

### Added

- **Word timings in transcripts.** A `dev.antiphony.audio.transcript#segment` may carry `words`, an
  array of `{ startMs, endMs, text }` (`#word`), wherever a transcript is served. Both transcribers
  fill it in: Whisper on Workers AI and ElevenLabs Scribe already reported words, and the adapters
  dropped them. It is absent when a provider gives no word timings, and on transcripts made before
  this version until the post is reprocessed. `text` stays each segment's canonical text.

Additive, so patch. Carried by `@phonicfactory/antiphony-shared` `0.20.4`.

## [0.12.11] — 2026-12-29

### Added

- **Hosted replies to registered remote prompts** on `dev.antiphony.audio.createPost`: when
  `reply.parent.uri` is not a hosted post, Antiphony checks `remote_posts` for the calling tenant
  and accepts a flat public remote prompt (`space === null`, `kind === 'prompt'`) with matching
  `cid` and `reply.root === reply.parent`. Accepts optional tenant-asserted **`rootAuthorId`**
  (defaulting to the remote post's `repoDid`) to populate `posts.root_author_id` so
  `listPosts?rootAuthor=` and branch reply gating work as for hosted prompts. Refuses remote space
  records and remote replies, `rootAuthorId` on prompts or blank, and `rootAuthorId` values that
  disagree with a hosted parent's root author.
- **`parentUri`** on `dev.antiphony.audio.getThread`: optional AT URI alternative to `id`
  (tenant-authenticated only; pass exactly one of `id` or `parentUri`). Resolves a hosted parent
  (`parent`) or a registered remote parent (`remoteParent`) and returns its direct hosted replies
  queried by `reply_parent_uri`.

Additive, so patch. Carried by `@antiphony/shared` `0.20.3` and `@antiphony/client` `0.6.5`.

## [0.12.10] — 2026-12-27

### Added

- **`space`** on `dev.antiphony.audio.getRemoteThread`: optional space URI
  (`at:space/{authority}/{type}/{skey}`) that returns only replies in that space. Without it, a
  remote thread can span spaces (including flat replies), preserving public-question + reply-space
  threads. The `root` lookup itself is unfiltered so a root outside the reply space is still
  returned on the first page.

Additive, so patch. Carried by `@antiphony/client` `0.6.4`.

## [0.12.9] — 2026-12-27

### Added

- **`excludeSpaceType`** on `dev.antiphony.audio.listPosts`: optional space-type NSID (e.g.
  `audio.voxpop.space.private`) that omits posts stored in spaces of that type while keeping flat
  posts and posts in other space types. Applies to both the acting actor's posts and `rootAuthor`
  replies, so tenants can paginate past hidden space types without client-side starvation.

Additive, so patch. Carried by `@antiphony/client` `0.6.2`.

## [0.12.8] — 2026-12-22

Processing classes per request ([`specs/processing-classes.md`](./specs/processing-classes.md)).

### Added

- **`classes`** on the processing request (`dev.antiphony.audio.defs#processingRequest`, so
  `createPost`, `reprocessPost`, `POST /api/v1/posts` and remote-post registration and
  reprocess): per stage, `standard` or `premium`. `standard` runs only the app's standard
  providers (RNNoise, Whisper on Workers AI, the transcode service); `premium` tries its premium
  ones (the ElevenLabs providers) first and falls through to standard only for a clip no premium
  provider accepts. Absent means the app's providers as configured, as before. Kept with the post;
  omitted on a later request keeps them, sent it replaces them. Names no stage.
- A class the app's providers cannot serve is refused with **400 `PROCESSING_CLASS_UNAVAILABLE`**,
  whose details name the stage, the class asked for and the classes available. A stage with no
  provider at all still settles `skipped`.
- **`processing`** on `dev.antiphony.server.describeServer`: per stage, the classes the
  deployment's default configuration serves.

Additive, so patch. Carried by `@antiphony/shared` `0.20.2` (`ProcessingClassSchema`,
`ProcessingClassesSchema`, `ProcessingClassesServedSchema`, `PROCESSING_CLASSES`).

## [0.12.7] — 2026-12-18

Transcription vocabulary hints, step 2
([`specs/transcript-hints-and-corrections.md`](./specs/transcript-hints-and-corrections.md) § 2).

### Added

- **`transcribeHints`** on the processing request (`dev.antiphony.audio.defs#processingRequest`,
  so `createPost`, `reprocessPost`, `POST /api/v1/posts` and remote-post registration): up to 50
  words or short phrases of up to 64 characters that the audio is likely to contain, such as a
  show's name. Sent to the transcriber first, ahead of the post's text and the tenant's
  vocabulary. Kept with the post, so a re-transcribe uses them again; omitted on a later request
  keeps them, `[]` clears them. Names no stage.
- **`hinted`** on the transcript record (`dev.antiphony.audio.transcript`): `true` when hints
  were sent and the provider used them. Provenance for a transcript that echoes or misspells a
  hint.
- **Operator:** `transcribe.params.vocabulary` in `ANTIPHONY_PROCESSING_PROFILES`, the
  per-tenant word list.

Additive, so patch: one optional request field and one optional record field. Carried by
`@antiphony/shared` `0.20.1` (`TranscribeHintsSchema`, `MAX_TRANSCRIBE_HINTS`,
`MAX_TRANSCRIBE_HINT_LENGTH`).

## [0.12.6] — 2026-12-16

Wave 2 schema and boundary hardening: adds explicit `.max()` bounds across XRPC query/body
schemas and `GET /api/v1/audio`, aligns XRPC validation error messages, and adds Zod validation
to Postgres tenant reads and external ATProto/rendition/ElevenLabs responses.

### Changed

- **Inbound bounds & XRPC error consistency**: added `.max(512)` bounds to `getPost`, `getThread`,
  `listPosts`, `getPlaybackUrl`, `getAudio`, `reprocessPost`, `deletePost`, and `eraseAuthor`
  ID/cursor/CID parameters; `listDids.cursor` now rejects empty strings consistently with other
  list endpoints; `createPost` and `reprocessPost` now use `parseInput()` for actionable
  `path: message` diagnostics; `GET /api/v1/audio` validates query parameters with Zod.
- **Outbound boundary validation**: added Zod `.safeParse()` validation to
  `postgresTenantDependencies`, `didDocumentResolver` (preventing crashes on non-array `service`),
  `httpWaveform` (bounding peaks count and `[0, 100]` range), and ElevenLabs Scribe responses.
- **Lexicon docs**: clarified `dev.antiphony.tenant.register` prose (`webhookUrl: ""` to clear).

## [0.12.5] — 2026-12-16

Schema and API contract audit hardening: adds missing AT Protocol lexicon definitions for the
existing `dev.antiphony.space.*` methods, brings `getThread` pagination into Lexicon v1 compliance,
and prevents internal database schema errors from being misclassified as client `400` responses.

### Added

- **`lexicons/dev/antiphony/space/`**: formal AT Protocol lexicon documents for
  `dev.antiphony.space.defs` (`#spaceView`), `dev.antiphony.space.getSpace`,
  `dev.antiphony.space.putSpace`, and `dev.antiphony.space.deleteSpace`, covered by
  `lexicon-parity.test.ts` and `lexicon-params.test.ts` plus a new completeness guard asserting
  every `XRPC_NSID` has a lexicon file.

### Fixed

- **`dev.antiphony.audio.getThread`**: omits `cursor` on the final page instead of emitting
  `cursor: null`, conforming to AT Protocol Lexicon v1 and matching `listPosts`, `getRemoteThread`,
  `listRemotePosts`, and `listDids`.
- **Uncaught `ZodError` handling**: `xrpcErrorHandler` and REST `errorHandler` now treat uncaught
  `z.ZodError` as `500 InternalServerError` (and report to Error Reporting) rather than `400`, and
  `space-dependencies.ts` / `did-registry-dependencies.ts` use `.safeParse()` on Postgres rows.
- **`@antiphony/shared`**: `TenantViewSchema.webhookUrl` now uses `httpsUrl().max(2048)` and
  `SpacePlacementSchema.authorSegment` reuses `DidStringSchema`.

## [0.12.4] — 2026-12-15

A batch read for hosted posts ([#301](https://github.com/bbthorson/antiphony/issues/301)).
Additive, so patch: one new query; nothing existing changes. Carried by `@antiphony/shared`
`0.20.0` and `@antiphony/client` `0.6.0`.

### Added

- **`dev.antiphony.audio.getPosts`** (query, service auth; acting actor optional): up to 25 hosted
  posts by id (`?ids=…&ids=…`), as `{ posts }` in request order, each the view `getPost` returns
  for the same acting actor. The local-post twin of `getRemotePosts`, for a tenant that keeps its
  own list of post ids (a collection, a curated feed, search hits). An id that does not exist, was
  deleted or erased, or is another tenant's is left out, and a repeated id is returned once. A
  failed read is an error, never an omission, so a tenant can prune its own index on a missing
  post. One storage read and one hydration round per call. No public projection: unlike `getPost`,
  a call without a service token is `401`.
- `@antiphony/shared`: `XRPC_NSID.GetPosts`, `MAX_POSTS_BATCH`, `GetPostsQuerySchema`,
  `PostsViewSchema`. `@antiphony/client`: `getPosts(ids, { actor })`.

## [0.12.3] — 2026-12-11

Closes the playback-signing transition
([`specs/playback-signing-with-service-did.md`](./specs/playback-signing-with-service-did.md) § 4).
Patch: the only URLs it stops accepting were v1 URLs, never minted since 0.12.2 and all expired
an hour after it shipped, so no URL a client can hold changes meaning.

### Removed

- **v1 playback signatures** (HMAC-SHA256 keyed by `ANTIPHONY_PLAYBACK_SECRET`). The audio proxy
  verifies only v2 (ES256 with the service key). A 32-byte `sig` is invalid, which for audio in a
  space means 404, like any other bad signature.
- **`ANTIPHONY_PLAYBACK_SECRET`.** No longer read, including its startup length check. A deployment
  that still has it set starts normally; delete it.

## [0.12.2] — 2026-12-11

Playback for audio in a space is signed with the service DID, spaces depend on the service
identity instead of a separate secret, and tenants read their own bytes with service auth
([`specs/playback-signing-with-service-did.md`](./specs/playback-signing-with-service-did.md)).
Additive, so patch: one new query and a new `/health` field; no existing route, field or URL shape
changes. Carried by `@antiphony/shared`
`0.19.0` and `@antiphony/client` `0.5.0`.

### Changed

- **Playback URLs for audio in a space are signed with the service key.** `sig` is ES256 with
  the `#atproto` key of the deployment's DID document over `antiphony-playback-v2\n{objectPath}\n{exp}`:
  compact, low-S, base64url (86 characters, was 43). Anyone can verify one against
  `/.well-known/did.json`. The URL keeps its shape (`url`, `exp`, `sig`), so clients that detect
  signed URLs by `exp` and `sig` are unaffected.
- **Spaces need a published DID document**, not `ANTIPHONY_PLAYBACK_SECRET`. Without one,
  `putSpace` answers `503` (`SpacesUnavailable`) with the reason, and spaced audio gets no URL,
  as before.
- **Startup refuses a malformed service key** (`ANTIPHONY_SERVICE_SIGNING_KEY` not 64 hex
  characters, or a public key that is not a `z…` Multikey). A missing key still starts.
- Webhooks and playback share one signer (`lib/service-signing-keypair.ts`).

### Added

- **`dev.antiphony.audio.getAudio`** (query, service auth): streams a blob the tenant stored, in a
  space or not, with optional `format=mp3` and single-range support; `Cache-Control: private,
  no-store`. For server reads (downloads, transcodes), so signed playback URLs stay with the
  browsers that play them. Shares the audio proxy's read path. `@antiphony/client` `getAudio`.
- **`GET /health` reports `spaces`**: `{ status: "ready" }`, or `{ status: "unavailable", reason }`
  naming the missing or mismatched setting, never its value.
- **`ANTIPHONY_SERVICE_PREVIOUS_PUBLIC_KEY`** (var, optional): during a key rotation the proxy
  also accepts playback URLs signed by this key, for the hour they live.

### Deprecated

- **`ANTIPHONY_PLAYBACK_SECRET`.** No longer signs anything or gates spaces. While it is set the
  proxy still accepts the HMAC URLs it signed, so links issued before the upgrade play until they
  expire. Delete it an hour after deploying; the v1 verifier is then removed.

## [0.12.1] — 2026-12-09

Operator visibility into audio processing ([`specs/processing-health.md`](./specs/processing-health.md)).
Additive, so patch. Carried by `@antiphony/shared` `0.18.0` and `@antiphony/client` `0.4.0`.

### Added

- **`dev.antiphony.tenant.getProcessingHealth`** (query, tenant JWT): per-stage status counts over
  the last 7 days, posts stuck in `pending` past 30 minutes with no live runner, and posts with a
  failed stage, each with its recorded reason. Names posts by id, never by author.
- **`dev.antiphony.tenant.redriveProcessing`** (procedure, tenant JWT): re-queue one post's pending
  processing, and with `retryFailed` its failed stages too. Requests no new stage, so it needs no
  acting actor and reaches posts whose author the tenant cannot act as.
- **Failure reasons.** A stage that fails records why on the post's internal processing state
  (`ProcessingState.errors`, at most 300 characters); a later success removes it. Not on the post view.
- `@antiphony/shared/types/processing-health` and `@antiphony/client` `getProcessingHealth` /
  `redriveProcessing`.

### Fixed

- The `process()` doc said a declined lease must not be retried; the queue consumer hands it back
  after 60 seconds, and each hand-back counts toward `max_retries`. The comment now says so.

## [0.12.0] — 2026-12-06

Full cutover to the `/xrpc/*` API surface and ATProto-native ES256/ES256K service auth. Breaking,
so minor. Carried by `@antiphony/shared` `0.17.1` and `@antiphony/client` `0.3.0`.

### Added

- **Multi-DID tenancy XRPC methods:** `dev.antiphony.tenant.registerDid`,
  `dev.antiphony.tenant.getDid`, `dev.antiphony.tenant.listDids`, and
  `dev.antiphony.tenant.unregisterDid`, with lexicons, `@antiphony/shared` codecs, and
  `@antiphony/client` methods.
- **Docs drift linter (`npm run test:docs`):** `scripts/check-docs.mjs` enforces env var parity,
  lexicon NSID parity, valid internal Starlight links, and zero retired route/config references.

### Removed

- **REST CRUD routes (`/api/v1/{posts,spaces,dids,remote-posts,stats,authors,audio/upload}`)** and
  OpenAPI/Scalar generation (`/openapi.json`, `/api/reference`). `GET /api/v1/audio` (media
  playback proxy) and `POST /api/v1/system/process-audio` remain.
- **Custom REST `op` JWT claim** from `atproto-service-auth` and `@antiphony/client`
  (`ServiceAuthOperation` is now XRPC `lxm`-only).

## [0.11.0] — 2026-11-25

Space URIs move to the `at:space/` form, following the atproto Spaces alpha of 2026-11-24
([`specs/spaces-beta-readiness.md`](./specs/spaces-beta-readiness.md)). Breaking, so minor.
`@antiphony/shared` 0.16.0 carries it.

### Changed

- **Space URIs are `at:space/{authority}/{type}/{skey}[/{authorDid}/{collection}/{rkey}]`**, in place of
  `at://{authority}/space/…`. Every post URI in a space, `SpaceView.uri`, and the remote-space URI
  in responses and webhooks (`remote.recheck_requested`) use the new form. Public URIs are unchanged.
- **Inputs take only the new form.** `reply.parent` / `reply.root` on post create, `uri` on
  `registerPost` / `PUT /api/v1/remote-posts`, `space` on `listRemotePosts` and `recheckRemoteSpace`,
  and `remoteSpace` on upload refuse `at://{authority}/space/…` (`RemoteUriUnsupported` / 400, or
  404 for a reply parent).
- `StrongRefSchema.uri` admits `at://` and `at:space/`. `RemoteSpaceUriSchema` and `SpaceViewSchema.uri`
  admit only `at:space/`.

### Migration

- `0012_space_uri_form.sql` rewrites stored space URIs and makes the generated reply and enrichment
  subject columns normalize, so posts recorded before the switch keep threading. Record values,
  and so CIDs, are unchanged: an alpha-era reply still holds its refs in the old form.

### Dependencies

- `@atproto/*` spaces alpha pins → `0.0.0-spaces-alpha-20261124235736`; `@atproto/lex-json` → `0.1.10`;
  root `overrides` removed.

## [0.10.10] - 2026-11-23

Additive enrichment stage (`assess`, Phase 1 — `specs/assess-stage.md`).

### Added

- **`assess` enrichment stage (Phase 1):**
  - `processing.assess` opt-in key on `createPost`, `reprocessPost`, `registerPost`, `reprocessRemotePost`, and `PATCH /api/v1/posts/{postId}`.
  - New `dev.antiphony.audio.assessment` enrichment record (`audio_assessments`, migration `0011`) lifted into `dev.antiphony.embed.audio#view.assessment` when `processing.assess === 'ready'`.
  - Built-in question sets `quality` (speech, intelligibility, substantive) and `relevance` (reply-only: answers prompt, on-topic), backed by Cloudflare Workers AI Clef (`@cf/cloudflare/clef-flash`, configurable via `ANTIPHONY_ASSESSOR`, `ANTIPHONY_APP_ASSESSORS`, `WORKERS_AI_ASSESS_MODEL`, `ANTIPHONY_APP_ASSESS_MODELS`, `ANTIPHONY_APP_ASSESS_SETS`).
  - `assess` added as a webhook `stage.settled` `stage` value. Receivers must ignore stage values they do not know so future stages remain additive.

## [Unreleased]

Readiness for the atproto Spaces public beta (December 1) and XRPC surface expansion. The OpenAPI
contract is unchanged, so the contract version does not move.

### Added

- **Public & ATProto inter-service reads on `getPost` and `getThread` (D-2, D-13):**
  - Both queries now accept anonymous requests (flat, non-space posts and flat replies only; rate-limited per IP) and ATProto inter-service JWTs (`Authorization: Bearer <jwt>`, `ES256`/`ES256K` verified against `iss`'s `#atproto` key, `aud` = Antiphony's service DID, `lxm` = method NSID; flat posts only; rate-limited per `iss` DID). Invalid Bearer tokens still 401.
- **Five new XRPC methods** (19 total, 26 lexicon documents):
  - `dev.antiphony.audio.listPosts` (`GET`) — cursor-paginated hosted post listing (`{ posts, cursor? }`), supporting `limit`, `cursor`, `kind`, and `rootAuthor`.
  - `dev.antiphony.audio.uploadAudio` (`POST`) — raw `audio/*` upload (`com.atproto.repo.uploadBlob` style, 25 MB cap, optional space query parameters, `Idempotency-Key`), sharing storage and validation logic with `POST /api/v1/audio/upload`.
  - `dev.antiphony.audio.deletePost` (`POST`) and `dev.antiphony.audio.eraseAuthor` (`POST`) — tenant-level hosted post deletion and paged author erasure.
  - `dev.antiphony.server.describeServer` (`GET`) — public deployment metadata (`service`, `version`, `status`, and `did` when published).
- **Named XRPC domain errors & `410 PostDeleted`:** `getPost` and `getThread` now return `410 PostDeleted` for posts in the caller's deletion ledger, and hosted-post/space/DID-registry domain codes (`PostDeleted`, `SpacesUnavailable`, `SpaceNotEmpty`, `AuthorityNotRegistered`, `DidTaken`, etc.) map to named XRPC symbols.

### Changed

- **Space reads (remote posts, Phase C) speak the November 12 Spaces protocol.** Spaces-capable
  PDSes from December 1 no longer answer the October 29 alpha protocol, and the old one doesn't
  work against them. `@atproto/space`, `@atproto/syntax` and `@atproto/crypto` are pinned to
  `0.0.0-spaces-alpha-20261113224550` and then `0.0.0-spaces-alpha-20261117141222`, the latest
  alpha before the beta (no migration prompt was published for it; unit suite and conformance
  pass unchanged).
  - The credential exchange is `com.atproto.space.authorizeSpaceSync`, with `credentialKey`,
    replacing `getSpaceCredential` and `credentialKid`. It registers for no notifications.
  - The record MAC on `com.atproto.space.getRecord` is requested with `Accept-Signature` (tag
    `atproto-space-record`). It comes back as an RFC 9421 `hmac-sha256` signature over an
    `Atproto-Space-Record` header, keyed with an HPKE-exported secret. This replaces the
    `atproto-space-want-mac` and `atproto-space-mac` headers.
  - Classification: `AccountNotAuthorized` (formerly `UserNotAuthorized`) and
    `InvalidClientAttestation` are `refused`. `UpstreamFailure` (a managed space's app didn't
    answer), `RepoTakendown` and `RepoDeactivated` are `unreachable` at any status.
  - Space record URIs are built with `SpaceRef#recordUri`, which replaces the removed
    `AtUri.makeSpace`. The URIs are byte-identical.
  - Checked against two in-process reference PDSes (`@atproto/dev-env` at the same pin): a
    member's delegation, `authorizeSpaceSync` with Antiphony's own key, `getRecord` with a
    verified MAC, `getBlob`, single-use delegations, an outsider refused, a missing MAC
    request answered `InvalidSpaceMac`, and a deleted space read as `deleted`. The check is
    committed as `space-repo.conformance.test.ts`, which is skipped unless `DEV_ENV_PATH` is set.
- **Space reads are built on `@atproto/lex-space`** (`SpaceReader`), replacing the hand-written
  credential exchange, request signing and MAC handling. Antiphony keeps its own network
  policy around it: every request is HTTPS-only, follows no redirects, has a timeout, and a
  blob read stops at its byte cap. The tenant's delegation token is spent at most once.
  Classification is unchanged. The library also checks each record's CID and each blob's bytes
  against their CIDs. New dependencies, pinned to the same alpha: `@atproto/lex-space`,
  `@atproto/lex-schema`, `@atproto/lex-json` and `@atproto-labs/did-resolver`. The Worker's
  gzipped upload grew from 416 to 529 KiB.
- **Specs use the beta's names.** [`specs/spaces-beta-readiness.md`](./specs/spaces-beta-readiness.md)
  maps the old protocol names to the new ones and sets out the December 1 plan, including the
  possible `at:space/` URI change. The specs tenants build from (`cross-repo-design.md`,
  `xrpc-surface.md`, `audio-service-mode.md`) now say `managedspace.checkAccess` where they said
  `simplespace.checkUserAccess`.

## [0.10.9] — 2026-11-11

Documentation of unchanged REST behaviour, idempotency on the XRPC `createPost`, and published
webhook schemas. **Patch**: two descriptions in the OpenAPI document; the XRPC and webhook
changes are outside the contract.

### Added

- **`@antiphony/shared` gains the webhook payload schemas and a signature verifier**:
  `WebhookEventSchema` (a union on `type` over the five events: `stage.settled`, `post.deleted`,
  `remote.gone`, `remote.changed`, `remote.recheck_requested`), one schema per event, the three
  header-name constants, and `verifyWebhookSignature({ secret, rawBody, signatureHeader })`, which
  checks the HMAC with WebCrypto in constant time. The notifier now builds its bodies from those
  same types, so the sender cannot drift from the schemas. The wire format is unchanged and the
  OpenAPI contract is untouched, so the contract version does not move for it. They ship in
  `@antiphony/shared` 0.14.1. The spec's event-id section is also corrected to the form
  the notifier builds for each event.
- **`dev.antiphony.audio.createPost` (XRPC) honours `Idempotency-Key`**, with the semantics of
  `POST /api/v1/posts`: a retry replays the stored `{ uri, cid }`, a duplicate still in flight
  answers 409 `Conflict`, and the claim is released when no post was created. XRPC-only: the
  OpenAPI document is unchanged, so the contract version does not move for it. A key sent to
  both surfaces by one actor is recorded separately on each; keys REST already stored are
  untouched.

### Changed

- **`PUT /api/v1/dids/{did}` and the `DIDs` tag no longer offer a Vox Pop org or a Bardcast
  table as an example.** Both are opensocial groups, whose DIDs name their group host and so
  fail this route's custody check ([`specs/audio-service-and-groups.md`](./specs/audio-service-and-groups.md),
  the 2026-11-02 finding). The descriptions now say so and point to remote posts. Nothing
  about the route changed.

## [0.10.8] — 2026-11-11

Counting a tenant's own posts ([`specs/tenancy-stats.md`](./specs/tenancy-stats.md)). Until now
a tenant could not ask how many posts it has: `GET /posts` is actor-scoped, and no route
counted. **Patch**: one new query on both surfaces, no new migration.

Built lexicon-first like 0.10.7: the lexicon is the contract, XRPC is the primary surface, and
the REST route is a twin over the same service method.

### Added

- **`GET /.well-known/did.json`**: Antiphony's own DID document (`did:web:api.antiphony.dev`),
  with a P-256 `#atproto` key and an `#antiphony_audio` service entry. It is served only when
  `ANTIPHONY_SERVICE_SIGNING_KEY` (secret) and `ANTIPHONY_SERVICE_PUBLIC_KEY` (var) are set and
  agree, and answers 404 as before otherwise. Not part of the OpenAPI contract, so `openapi.json`
  and the version are unchanged. `npm run generate:service-key -w @antiphony/core-api` makes the key.
  `serviceDid()` also now writes an explicit port as `%3A`, as did:web requires.
- **`dev.antiphony.tenant.getStats`** (`GET /xrpc/dev.antiphony.tenant.getStats`, and
  `GET /api/v1/stats`): post counts for the calling tenant. No parameters; the service token
  names the tenant, no acting actor is needed (one sent is ignored), and the read rate limit
  applies (60 per minute per client IP).
  - The answer is `{ posts, remotePosts, asOf }`. `posts` counts hosted posts and
    `remotePosts` the remote posts the tenant registered, never in `posts`. Each is
    `{ totals, windows: { last24h, last7d } }`, and each of those is `{ posts, prompts,
    replies }`, where `posts` is `prompts + replies` and a reply is a post with a reply reference.
  - `asOf` (ISO datetime) is the one read time every figure was counted at, and the end of both
    windows. A window is by creation time and includes a row exactly at its edge; for a remote post
    that is its record's own `createdAt`, not when it was registered. `last7d` includes `last24h`.
  - A tenant with no posts gets zeros, not 404. XRPC answers the bare body; REST wraps it in the
    envelope. Counts only: there are no per-author figures, date ranges or other tenants' numbers.
- **Lexicons** `dev.antiphony.tenant.getStats` and `dev.antiphony.tenant.defs` (`counts`,
  `windows`, `postStats`), and OpenAPI tag `Tenant`.
- `@antiphony/shared` gains `TenantStatsSchema` (with `PostStatsSchema`, `StatWindowsSchema` and
  `StatCountsSchema`) and `XRPC_NSID.GetStats`. Released in `@antiphony/shared` 0.14.0, with
  the remote-post schemas below and 0.10.7's.
- **Remote posts over XRPC.** Every remote-post operation is now an XRPC method, so an app can do
  all its remote-post work over `/xrpc` and never call `/api/v1/remote-posts`. **XRPC only**: no
  REST route is added or changed (`openapi.json` is unchanged), so this needs no contract-version
  bump. Each method is the twin of an existing route and calls the same code, with the same auth
  (a service token, no acting actor), rate limits and body limits:
  - **`dev.antiphony.audio.registerPost`** (procedure; `PUT /api/v1/remote-posts`): the same
    input, answered with `defs#remotePostView`. Always 200: XRPC has no created status, so a first
    registration and a repeat or an edit answer alike. Processing is dispatched as on REST.
  - **`dev.antiphony.audio.getRemotePost`** (query; `GET ?uri=`): one view by `uri`.
  - **`dev.antiphony.audio.getRemoteThread`** (query; `GET /thread?root=`): `root`, `limit`
    (1–100, default 50) and `cursor` in; `{ root?, replies, cursor? }` out. Unlike REST, `root` is
    **absent** (not null) on later pages or when the root isn't registered, and the cursor is
    `cursor`, absent on the last page, not `nextCursor`.
  - **`dev.antiphony.audio.reprocessRemotePost`** (procedure; `PATCH ?uri=`): `{ uri, processing }`
    in, with the URI in the body; the view out.
  - **`dev.antiphony.audio.unregisterPost`** (procedure; `DELETE ?uri=`): `{ uri }` in,
    `{ uri, deleted }` out.
  - **`dev.antiphony.audio.recheckRemoteSpace`** (procedure; `POST /recheck`): the same input and
    counts.
  - **Named errors** for the REST codes, declared in each lexicon: `RemoteUriUnsupported`,
    `RemoteRequestInvalid`, `RemoteDelegationRefused`, `RemoteRecordNotFound`,
    `RemoteRepoUnreachable`, `RemoteCidMismatch`, `RemoteRecordInvalid`,
    `RemoteBlobSpaceMismatch`, `RemotePostNotFound` and `RemotePostDeleted`.
  - **XRPC error symbols for more statuses:** 410 is `Gone`, 413 `PayloadTooLarge` and 503
    `ServiceUnavailable`, and any other 4xx without a symbol is `InvalidRequest`. Until now an
    unlisted status, a client error included, answered `InternalServerError`. No status that
    already had a symbol changed.
  - `@antiphony/shared` gains `RemoteThreadPageSchema`, `ReprocessRemotePostRequestSchema`,
    `UnregisterRemotePostRequestSchema` and the six NSIDs in `XRPC_NSID`. These complete the
    remote-post XRPC methods its release was waiting for.

## [0.10.7] — 2026-11-11

Listing remote posts. Until now a remote post could be read only by its URI or as part of a
thread, so a tenant whose prompts live in other repos had no way to page through them.
**Patch**: two new queries, each on both surfaces, and one migration.

These are the first methods built lexicon-first ([`specs/xrpc-surface.md`](./specs/xrpc-surface.md)):
the lexicon is the contract, XRPC is the primary surface, and the REST route is a twin over
the same code. Their shapes follow atproto's own lists (`com.atproto.repo.listRecords`,
`app.bsky.feed.getPosts`), not the older REST lists.

### Added

- **`dev.antiphony.audio.listRemotePosts`** (`GET /xrpc/dev.antiphony.audio.listRemotePosts`,
  and `GET /api/v1/remote-posts/list`): one page of the calling tenant's registered remote
  posts, newest first by the record's `createdAt`.
  - Optional filters, which combine: `repo` (the DID whose repo holds the record), `space`
    (`at://{authority}/space/{type}/{skey}`) and `kind` (`prompt` | `reply`).
  - `limit` 1–100 (default 50) and `cursor`. The answer is `{ posts, cursor? }`: `cursor` is
    **absent** on the last page, not null, and the array is named `posts`, not `items`.
  - The cursor is opaque and names a position, so paging carries on when the row a page
    ended at has since been removed. One this method didn't issue is 400: XRPC
    `InvalidCursor`, REST `INVALID_CURSOR`.
- **`dev.antiphony.audio.getRemotePosts`** (`GET /xrpc/dev.antiphony.audio.getRemotePosts`,
  and `GET /api/v1/remote-posts/batch`): up to 25 registered posts by URI (`uris`, repeated),
  answered as `{ posts }` in the order asked. A URI the tenant hasn't registered is left out
  rather than failing the call.
- **Lexicon definitions** `dev.antiphony.audio.defs#remotePostView` and `#remoteSpace`: the
  `RemotePostView` the REST routes already return, now stated in the lexicons.
- `@antiphony/shared` gains `RemotePostListViewSchema`, `RemotePostsViewSchema`,
  `MAX_REMOTE_POSTS_BATCH` and the two method NSIDs in `XRPC_NSID`. Released in
  `@antiphony/shared` 0.14.0, with 0.10.8's.
- Migration `0010_remote_posts_list.sql`: indexes for the listing, tenant-wide and per repo.
- **Lexicon `processing` on `dev.antiphony.embed.audio#view`**, with the new def `dev.antiphony.audio.defs#processingView`: the per-stage status the API already returned, now stated in the lexicons so a generated client keeps it. No wire change.

## [0.10.6] — 2026-11-02

Remote posts read on a delegation ([`specs/audio-service-mode.md`](./specs/audio-service-mode.md),
Phase C): Antiphony reads a space record and its blob from the writer's PDS itself, on a
member's delegation the tenant passes, instead of taking the tenant's word for it.
**Patch**: new optional fields, a new route and webhook, and one more value in
`deletionCheck`. `@antiphony/shared` 0.13.0 carries Phase B's schemas and these.

### Added

- **`delegationToken`** (and optional **`clientAttestation`**) on
  `PUT /api/v1/remote-posts` for a space record.
  - Mint the token from a member's PDS (`com.atproto.space.getDelegationToken`) just before
    the call: it's single use and lives 60 s. The member must hold a role that can read the
    space. The attestation is for a space that only admits listed apps.
  - Antiphony exchanges the token at the space's authority for a credential bound to a key
    of its own. It reads the record from the writer's PDS, verifying the host's record MAC,
    and then the blob, both checked as for a repo record (§3, §4.1).
  - The audio is stored private for that space and plays from signed URLs only. The view
    says `verified: "fetched"` and `deletionCheck: "recheck"`.
  - A delegation the authority refuses is 403 **`REMOTE_DELEGATION_REFUSED`**. A host
    answers a missing space the same way, so this never means "gone". A deleted space is 404
    `REMOTE_RECORD_NOT_FOUND`, and an unreachable authority 503.
  - A delegation for a row that was only pushed reads it and upgrades it to `fetched`.
- **`POST /api/v1/remote-posts/recheck`** `{ space, delegationToken, clientAttestation? }`:
  - It rechecks the tenant's records in one space on one fresh delegation, at most 100 rows
    not checked in the last ten minutes per call, and returns
    `{ space, checked, removed, changed, remaining }`.
  - Unchanged rows are noted, and a pushed row becomes `fetched`. Edits are taken and
    reprocessed (`remote.changed`). A record gone on two rechecks an hour apart is removed
    (`remote.gone`), and a deleted space reads as gone for every row.
- **`remote.recheck_requested`** webhook (`{ type, originAppId, uri, space, occurredAt }`).
  - A space credential lasts ten minutes, so the hourly sweep never reads a space record
    itself. It asks the tenant instead, for each space that's due and holds a row read on a
    delegation.
  - Spaces with pushed rows only aren't asked about; the tenant can still recheck them.
- **`deletionCheck: "recheck"`** on `RemotePostView`, for a space record read on a
  delegation.
- Migration `0009_remote_space_rechecks.sql`: the sweep index covers repo records only, and a
  per-space index serves rechecks.

### Changed

- `bytesFrom: "fetch"` is now accepted for a space record that has a `delegationToken`; it's
  that registration's default. Without a delegation, a space record is still pushed
  (Phase B).
- core-api depends on `@atproto/space` and `@atproto/crypto` at
  `0.0.0-spaces-alpha-20261029171913`, pinned exactly. `@atproto/syntax` moves to the same
  alpha, with root `overrides` as `specs/audio-service-mode.md` §12 lists.

## [0.10.5] — 2026-11-02

Remote posts in spaces ([`specs/audio-service-mode.md`](./specs/audio-service-mode.md),
Phase B): a record in a space Antiphony can't read, such as a player's reply in
a Bardcast table's campaign space, registered with the record body and bytes the
tenant read. **Patch**: new optional request fields, new view fields, and one
refusal (`REMOTE_BLOB_PRIVATE`) that no longer happens.

### Added

- **`remoteSpace` on `POST /api/v1/audio/upload`**: a space URI,
  `at://{authority}/space/{type}/{skey}`, for a space held outside Antiphony.
  The blob is stored private, marked with that space and its authority, with no
  Antiphony space needed. Not beside `spaceType` / `skey` / `spaceAuthority`,
  and not for a space under the app DID or a DID the app registered (400: those
  are hosted here). The first upload of the same bytes still decides where they
  live.
- **Space records on `PUT /api/v1/remote-posts`**:
  `at://{authority}/space/{type}/{skey}/{authorDid}/dev.antiphony.audio.post/{rkey}`,
  with `record` (the body as the tenant read it) and `bytesFrom: "upload"` (the
  default for a space record). Antiphony checks the body hashes to `cid` and is
  an audio post (422 `REMOTE_RECORD_INVALID`), and that its blob is an upload of
  this tenant stored private for that same space (422 if never uploaded; 409
  `REMOTE_BLOB_SPACE_MISMATCH` if it's private for another space, or public with
  no verified public record referencing it). `bytesFrom: "fetch"` on a space
  record is 400 `REMOTE_URI_UNSUPPORTED`; `record` missing for a space record or
  sent for a repo record is 400 `REMOTE_REQUEST_INVALID`. A space record's audio
  plays from signed, expiring URLs only.
- **`bytesFrom`** on registration (`fetch` | `upload`). For a repo record,
  `upload` means the bytes must already be this tenant's upload, and nothing is
  downloaded.
- **`RemotePostView`** gains `space` (for a space record), `verified`
  (`fetched` | `pushed`) and `deletionCheck` (`sweep` | `tenant`). A pushed
  record proves its content, not that the tenant can read the space. **Antiphony
  can't see a space record deleted before Phase C: the tenant's `DELETE` is its
  only deletion signal**, and the hourly sweep skips it.
- Migration `0008_remote_space_records.sql`: `space` and `verified` on
  `remote_posts`, and a sweep index over fetched rows only.

### Changed

- **Visibility by reference replaces 409 `REMOTE_BLOB_PRIVATE`.** A public repo
  record whose audio is stored here as private (a space's) now turns that audio
  public, on the original and every processed variant, once Antiphony has
  downloaded the bytes from the record's repo and checked them. Private audio is
  never made public by a pushed record, and public audio never turns private.
  Hosted posts still refuse audio stored for another space.
- A processed variant of audio in a space under a DID other than the app DID is
  now marked with that authority too, as its original is.

## [0.10.4] — 2026-11-02

Remote posts: audio whose `dev.antiphony.audio.post` record lives in a repo
Antiphony doesn't host, such as a person's PDS or a group's repo on its group
host ([`specs/audio-service-mode.md`](./specs/audio-service-mode.md), Phase A:
public repo records). **Patch**: new routes, and one added webhook field.

### Added

- **`PUT /api/v1/remote-posts`** registers a record by `{ uri, cid, processing? }`.
  Antiphony reads it from the repo its URI names, recomputes its CID (409
  `REMOTE_CID_MISMATCH` if it isn't `cid`), checks it is an audio post, and copies
  its blob after checking the bytes hash to the blob ref and are audio (422
  `REMOTE_RECORD_INVALID`). 404 `REMOTE_RECORD_NOT_FOUND` when the repo says the
  record doesn't exist, 503 `REMOTE_REPO_UNREACHABLE` when it can't be read, 400
  `REMOTE_URI_UNSUPPORTED` for anything but `at://{did}/dev.antiphony.audio.post/{rkey}`,
  409 `REMOTE_BLOB_PRIVATE` for bytes stored here as private audio. A repeat is a
  no-op (200, `201` the first time); a new `cid` takes the edit.
- **`GET /api/v1/remote-posts?uri=`** (404 `REMOTE_POST_NOT_FOUND`, 410
  `REMOTE_POST_DELETED`), **`GET /api/v1/remote-posts/thread?root=`** (the
  registered replies under a root, oldest first, paged), **`PATCH
  /api/v1/remote-posts?uri=`** (request processing) and **`DELETE
  /api/v1/remote-posts?uri=`**. The view is `RemotePostView`: `uri`, `cid`,
  `kind`, `authorDid`, the record, the hydrated `embed`, `available` and
  `registeredAt`.
- **`uri` on every `stage.settled` webhook**, hosted and remote. `postId` is
  absent for a remote post.
- **`remote.gone`** and **`remote.changed`** webhooks, sent when the hourly sweep
  removes a registration whose record is gone from its repo (two checks an hour
  apart) or takes an edit.
- Migration `0006_remote_posts.sql`: `remote_posts`, `deleted_remote_posts`,
  and a tenant column on `audio_transcripts`.

## [0.10.3] — 2026-11-01

Posts and spaces under a DID the app registered, such as a group's
([`specs/did-plc-and-multi-did-tenancy.md`](./specs/did-plc-and-multi-did-tenancy.md)
§3, step B). **Patch**: every new field is optional and defaults to today's
behaviour (the app's own DID); existing posts, spaces and URIs are unchanged.

### Added

- **`authority`** on `POST /api/v1/posts` and XRPC `createPost`: write the post
  under a DID registered with `PUT /api/v1/dids/{did}`. Its URI is
  `at://{authority}/…`, and a `space` it names must exist under the same
  authority. A reply always has its parent's authority: omit it or name the same
  one (400 otherwise). An authority the app hasn't registered is 400
  `AUTHORITY_NOT_REGISTERED`; a registered one whose document no longer names
  this deployment is 503 `AUTHORITY_CUSTODY_UNPROVEN` (re-checked hourly, like
  the app DID). Naming the app DID is the same as naming none.
- **`?authority=`** on `PUT`, `GET` and `DELETE /api/v1/spaces/{spaceType}/{skey}`:
  a space is keyed by its authority too, so two groups can each have a space
  with the same type and key. Space views gain **`authority`**.
- **`spaceAuthority`** on `POST /api/v1/audio/upload`, beside `spaceType` and
  `skey`; the response's `space` carries `authority` when it isn't the app DID.
- **`DELETE /api/v1/dids/{did}`** unregisters a DID, refused with 409
  `DID_IN_USE` while any post or space is under it.
- Migration `0005_authority.sql`: foreign keys keep a post's or space's
  authority to a DID registered to its own app.

## [0.10.2] — 2026-11-01

A tenant can register DIDs it acts for besides its app DID, such as a group's
([`specs/did-plc-and-multi-did-tenancy.md`](./specs/did-plc-and-multi-did-tenancy.md)
§3, step A). **Patch**: new routes only. Registering a DID doesn't yet let a
post or space go under it; that is the next step.

### Added

- **`PUT /api/v1/dids/{did}`** registers a DID with `{ role: "group",
  subjectRef? }`. Antiphony resolves the DID's document first and requires it to
  name this deployment as its space host, as the app DID's does (400
  `DID_CUSTODY_DISPROVED`, 503 `DID_UNREACHABLE`). A DID belongs to at most one
  tenant (409 `DID_TAKEN`, also for another tenant's app DID). A repeat is a
  no-op (200, `201` the first time); a different role or subject is refused (409
  `DID_REGISTERED_DIFFERENTLY`). A deployment without `ANTIPHONY_PDS_HOST`
  answers 503 `DIDS_UNAVAILABLE`, since it can't check that the document names
  it.
- **`GET /api/v1/dids/{did}`** and **`GET /api/v1/dids`** (newest first,
  `limit` 1–200, `cursor`) read the calling tenant's registrations. Another
  tenant's DID reads as 404.
- Migration `0004_tenant_dids.sql`.

## [0.10.1] — 2026-11-01

A member's own post in a space can carry the member's DID in its URI
([`specs/audio-service-and-groups.md`](./specs/audio-service-and-groups.md)
G3, G5). **Patch**: one new optional field, defaulting to today's behaviour.

### Added

- **`spaceAuthor`** on `POST /api/v1/posts` and XRPC
  `dev.antiphony.audio.createPost`: `authority` (the default, unchanged: the
  tenant's DID is the author segment) or `actor` (the acting actor's own DID,
  from `X-Antiphony-Acting-Actor-Did`). `actor` needs a post that lands in a
  space and a valid acting actor DID, or it is a `400` (`InvalidRequest` over
  XRPC). The segment is chosen per post: a reply doesn't inherit its parent's.
  This replaces "the author segment is always the authority's DID" (authority
  model D8) for members' records only; Vox Pop's reply spaces are unaffected.

## [0.10.0] — 2026-10-27

Deleting posts and their audio ([`specs/deletion.md`](./specs/deletion.md)).
Until now nothing could be removed. **Minor**: the routes are additive, but
two existing things can now mean something new.

### Added

- **`DELETE /api/v1/posts/{postId}`** hard-deletes a post: its record, its
  transcript, and every blob and rendition no remaining post in the tenant
  references. `?replies=delete|keep|keep-with-did` (default `delete`) decides
  what happens to the replies below it; `keep-with-did` keeps each reply that
  has an `authorDid`. A kept reply keeps its URI, CID and space. A large subtree
  is removed over several calls, deepest first and the post last, reported by
  `complete`. A repeated delete answers `status: already-deleted`.
- **`POST /api/v1/authors/{authorId}/erase`** deletes every post an author wrote,
  paged by `limit` (default 100, at most 200), for account erasure. The author's
  own posts are always deleted; `replies` governs other people's replies below
  them.
- **`DELETE /api/v1/spaces/{spaceType}/{skey}`** deletes an empty space
  (`409`, `SPACE_NOT_EMPTY`, while posts remain).
- A **`post.deleted`** webhook per deleted post, on the tenant's existing
  webhook URL and signature.

### Changed

- **BREAKING:** `GET /api/v1/posts/{postId}` answers **`410`** with
  `code: POST_DELETED` for a post the tenant deleted. A never-existent id is
  still `404`.
- **BREAKING (meaning):** a reply's `reply.parent` and `reply.root` StrongRefs
  can now name a post that no longer exists, when the post was deleted with
  `replies=keep` or `keep-with-did`. Until now they always resolved. No field
  changed.
- Stage-settled webhooks gain `"type": "stage.settled"`, so a receiver can tell
  them from `post.deleted`. Additive.
- Deletes need only the service token; no `X-Antiphony-Acting-Actor` is
  required. Who may delete is the calling app's decision.

### Internal

- Migration `0003_deletion.sql`: the `deleted_posts` ledger (URI and time only),
  the `blob_deletions` queue, and indexed references for the shared-blob check.
  The hourly cron finishes any blob deletion a call left queued.
- Processing records every variant it writes (`processing.derivedBlobCids`), so
  a delete finds a denoised blob that a trim in the same pass replaced. Variants
  written before this release aren't recorded.

`@antiphony/shared` gains `RepliesPolicySchema`, the deletion result schemas,
`EraseAuthorRequestSchema` and the optional `derivedBlobCids` on
`ProcessingStateSchema`. That needs a package release (`0.10.0` on the package
axis) before a consumer can import them; this entry doesn't publish one.

## [0.9.2] — 2026-10-17

Documentation of the contract only; no request, response or runtime validation
changes. **Patch.**

### Fixed

- **URL fields declare `format: uri` again.** `embed.audio#view.url` and a
  space's `managingAppEndpoint` carry `format: "uri"` alongside their
  `http`/`https` scheme `pattern` in `openapi.json`, matching the lexicons
  (`actor.profile.rssFeed` gets the same fix in `@antiphony/shared`, but no
  REST route returns it). The format was dropped by the zod 4 migration (the scheme
  `.regex()` claimed the schema's single format slot after `.url()`); the
  runtime has validated these fields as URLs throughout, so a value that was
  valid before is valid now. A client generated from the document may now type
  them as URIs.
- **`GET /api/v1/posts/{postId}` no longer says "signed audio URL".** The post
  view's playback URL points at the audio proxy (`GET /api/v1/audio`), which
  streams the bytes, and is signed and expiring only for audio in a space. The
  `Audio` tag and `POST /api/v1/posts` descriptions said the same stale thing
  ("signed-URL playback proxy", "signed-URL flow") and are corrected too.

## [0.9.1] — 2026-10-11

A clarification and a fix; no request or response shape changes. **Patch.**

### Fixed

- **XRPC `dev.antiphony.audio.createPost` declares `Forbidden`.** A reply by
  an actor who isn't a participant in the branch has always been refused with
  `403` / `Forbidden`, but the lexicon's `errors` didn't list it, so a client
  generated from the lexicon had no case for it.
- **A create can no longer report a post it didn't store.** Post ids are unique
  across tenants; when a new post's id was already held by another tenant's
  post, the write was skipped and the create still answered `200` with the
  id. It now fails with a `500`. Ids are TIDs, so this needed two tenants to
  mint the same id in the same microsecond.

## [0.9.0] — 2026-10-11

The 2026-10-11 decisions that must land before anyone keeps a real post
([`specs/atproto-authority-model.md`](./specs/atproto-authority-model.md) D7–D8,
[`specs/cross-repo-design.md`](./specs/cross-repo-design.md) §3.2 and §3.4).
A reply's StrongRefs and a space post's URI are sealed into every later reply's
CID, so these change now, while the corpus is still wipeable. **Minor**: two of
the three changes are breaking while `0.x`.

Ships with **`@antiphony/shared` 0.9.0**, which was prepared for 0.8.0 and never
published; it gains no new exports or schemas here, only corrected doc comments.

### Changed — BREAKING

- **The author segment of a space URI is the authority's DID** (D8), the
  tenant's app DID, for every post placed in a space:
  `at://{appDid}/space/{type}/{skey}/{appDid}/dev.antiphony.audio.post/{rkey}`.
  It used to be the acting actor's DID when one was asserted
  (`X-Antiphony-Acting-Actor-Did`). The person is the out-of-CID
  `authorId` / `authorDid` facets, as on a flat post. A space post created
  before this release keeps its old URI; a StrongRef naming it by the new shape
  is a `404`, like any URI that doesn't name where a post lives.
- **A reply's StrongRef CIDs are checked** on `POST /api/v1/posts` and XRPC
  `dev.antiphony.audio.createPost`. `reply.parent.cid` must be the parent's
  stored CID and `reply.root.cid` the thread root's, or the request is a `400`
  with `code: REPLY_CID_MISMATCH` (XRPC: the new named error
  `ReplyCidMismatch`). `reply.root.uri` must name the thread's root (the parent
  itself when it's a prompt, else the parent's own `reply.root`), or it's a
  plain `400`. Only the URI and the placement were checked before, so a
  placeholder CID was sealed into the reply.

### Added

- **A reply to a flat post may name a space** (`space: { type, skey }`) on
  `POST /api/v1/posts` and XRPC `createPost` (§3.2). As for a prompt, the space
  must exist for the tenant (`404`) and the audio must be stored in that same
  space (`400`). A reply's placement is at least as restrictive as its
  parent's: a reply to a post in a space still lands in that space, naming any
  other is a `400`, and replies further down the branch inherit it. Without a
  `space`, a reply to a flat post stays flat.

## [0.8.0] — 2026-10-10

atproto **spaces**, Phase 2 ([`specs/spaces.md`](./specs/spaces.md)): a tenant
can create spaces, upload audio and post into them, and that audio plays only
from signed, expiring URLs. **Minor**: everything is additive for a caller that
never names a space, with one behaviour change on the audio proxy, below.

### Added

- **`PUT /api/v1/spaces/{spaceType}/{skey}`** creates a space, or replaces its
  `readPolicy` / `writePolicy` (each `public`, `member-list` or `managing-app`;
  default `member-list`) and optional `managingAppEndpoint`. **`GET`** reads one.
  Service token only; the space's authority is always the caller's app DID, and
  the response's `uri` is `at://{appDid}/space/{type}/{skey}`. A deployment
  without `ANTIPHONY_PLAYBACK_SECRET` answers `503` (`SPACES_UNAVAILABLE`).
- **`POST /api/v1/audio/upload`** takes optional `spaceType` + `skey` form
  fields to store the blob privately in a space (`404` if the tenant has no such
  space), and answers with `space` when the blob is private. The first upload of
  a CID decides its visibility; later uploads of the same bytes never change it.
- **`space: { type, skey }`** on `POST /api/v1/posts` and XRPC
  `dev.antiphony.audio.createPost` (lexicon: `dev.antiphony.audio.defs#spaceKey`)
  places a prompt in a space. `404` for an unknown space; `400` when the audio is
  not stored in that same space, or when a flat post names audio that is.
- **Signed playback.** A spaced post's `embed.audio.url`, and
  `dev.antiphony.audio.getPlaybackUrl` for a private blob, carry `exp` + `sig`
  and expire after an hour. Re-fetch rather than store them.
- **`ANTIPHONY_PLAYBACK_SECRET`** (optional Worker secret, 32+ characters): the
  HMAC key for those signatures. A shorter value fails startup.
- `@antiphony/shared` 0.9.0: `SpaceKeySchema`, `SpacePolicySchema`,
  `SpaceRecordSchema`, `SpaceViewSchema`, `PutSpaceRequestSchema`, and `space`
  on `CreateAudioPostRequestSchema`.

### Changed

- **`GET /api/v1/audio`** answers `404` for private audio without a valid
  signature, and serves it with `Cache-Control: private, max-age=<seconds left>`
  rather than `public, immutable`. Public audio is unchanged, except that an
  unsigned `format=` request now costs one extra storage `head` on the canonical
  blob, checked before any rendition is read or transcoded.
- `dev.antiphony.audio.getPlaybackUrl` no longer promises a stable, unsigned
  URL for every blob: private ones are signed and time-limited, and a deployment
  that can't sign answers `RecordNotFound` for them.
## [0.7.0] — 2026-10-09

Ships with **`@antiphony/shared` 0.8.0** (the package axis; independent of this
contract number). **Minor, not patch**: two changes below tighten validation,
which [`specs/api-versioning.md`](./specs/api-versioning.md) counts as
breaking while `0.x`.

### Changed — BREAKING

- **Timestamps accept only strings and `Date`s.** `TimestampSchema` in
  `@antiphony/shared` (behind `createdAt` on posts and transcripts, and
  `updatedAt` / `leaseUntil` on processing state) no longer accepts the legacy
  Firestore shapes — a `{ seconds, nanoseconds }` object or an object with a
  `toDate()` method — or an epoch-millisecond number. Nothing in Antiphony has
  produced any of them since the move to Postgres: records are stored as JSON
  (ISO-8601 strings) and the wire has always carried ISO strings. In
  `openapi.json`, `createdAt` is now `anyOf: [string, string(date-time)]`.

  **Migration:** a consumer parsing Antiphony responses needs no change. A
  consumer that builds records itself and passes an epoch number or a Firestore
  `Timestamp` must pass `new Date(…)` or an ISO string instead.

- **Request string bounds on `POST /api/v1/posts`** (and the same shapes
  wherever they appear in the document): `StrongRef.uri` is capped at 512
  characters and `StrongRef.cid` at 128; each `langs` entry at 35; `selfLabels`
  at 10 entries of up to 128 characters. JSON bodies on `POST` / `PATCH
  /api/v1/posts` are capped at 256 KB (`413`). A request that parsed before can
  now fail; real values sit far below every cap.

### Changed

- **Out-of-range byte requests on `GET /api/v1/audio`** answer `416 Range Not
  Satisfiable` with `Content-Range: bytes */<size>` (RFC 7233) rather than a
  `206` with an inconsistent `Content-Range`.
- **OpenAPI document regenerated under zod 4 and `@hono/zod-openapi` 1.x.**
  Runtime validation is unchanged by the migration itself; what consumers of
  `openapi.json` see is:
  - parameter `description`s are now emitted on the parameter object as well as
    its schema;
  - the ISO-string member of the timestamp union carries `format: date-time`;
  - URL fields built on `httpsUrl()` (`embed.url`, `rssFeed`) no longer carry
    `format: uri`; the scheme `pattern` is what documents them.

### Fixed

- **The URL `pattern` in `openapi.json` was invalid.** After the zod 4
  migration, `httpsUrl()`'s case-insensitive regex was serialized with its flag
  inside the pattern (`"^https?:\\/\\//i"`), which demands a literal `/i`
  after the scheme and rejects every real URL for a consumer validating against
  the document. The pattern is now `^[Hh][Tt][Tt][Pp][Ss]?:\/\/` — the same
  strings are accepted at runtime as before — and a test fails if any pattern in
  the document carries a regex flag again.

## [0.6.0] — 2026-09-06

URL fields in the contract are restricted to the `http` and `https` schemes.
**Minor, not patch**: this TIGHTENS validation, so a value a consumer's parse
previously accepted can now fail. Under the pre-1.0 rules in
[`specs/api-versioning.md`](./specs/api-versioning.md), tightening a type is a
breaking change.

### Changed — BREAKING

- **`dev.antiphony.embed.audio#view.url` and `dev.antiphony.actor.profile.rssFeed`
  must be absolute `http:`/`https:` URLs.** Both were `z.string().url()`, which
  is `new URL()` underneath and therefore accepts every scheme. All of these
  parsed clean before this release:

      javascript:alert(1)
      data:text/html,<script>alert(1)</script>
      file:///etc/passwd
      vbscript:msgbox(1)

  That is not a cosmetic gap. `url` is the field a client hands to `<audio src>`
  and `rssFeed` is the field an app renders as `<a href>`, so a URL reaching
  either unchecked is a stored-XSS shape — validated once, fired for every
  viewer afterwards. One consumer already declined to trust the published
  contract here and re-narrowed the field on its own side; the point of this
  release is that nobody else has to.

  The rule lives in one place, `httpsUrl()`, newly exported from
  `@antiphony/shared` and `@antiphony/shared/types/url`. It is `.trim()` +
  `.url()` + an `^https?://` anchor checked against the RAW string — the anchor
  rather than a parsed `protocol` because HTML strips tabs and newlines out of
  URL attributes before dereferencing them, so a scheme split by a tab is a live
  `javascript:` URL that `new URL()` parses happily.

  Because the check is a string check rather than a `.refine()`, the schema
  stays a `ZodString`: it still composes with `.extend()`, and the constraint
  now surfaces in `openapi.json` as `"pattern": "^https?:\\/\\/"` instead of
  being invisible to consumers in other languages.

  **`http:` is allowed, deliberately.** `AudioEmbedView.url` is built by
  concatenating `ANTIPHONY_PUBLIC_BASE_URL`, which is `http://localhost:8787` in
  development and for self-hosted deployments. What this closes is scheme
  confusion, not transport confidentiality.

  **Migration:** a deployment already serving `https://…` needs no change. A
  caller storing a non-http(s) URL in `rssFeed` — no legitimate feed does — now
  gets a parse error naming the scheme.

### Added

- **`httpsUrl()`** on `@antiphony/shared` (root export and
  `@antiphony/shared/types/url`), so a consumer that validates its own URL
  fields can reuse the contract's rule instead of restating it.
- **`assertRequiredConfig()` now rejects a non-http(s) `ANTIPHONY_PUBLIC_BASE_URL`**
  at startup. With `url` restricted, a base URL missing its scheme turns every
  post view carrying audio into a hydration failure — the same quiet read-path
  outage the presence check already existed for, so it fails the same way:
  at boot, not per request.
- **`antiphony/no-bare-zod-url`** ESLint rule, on in `packages/shared` and
  `apps/core-api`, banning `z.string().url()`. `types/url.ts` is the single
  audited exception and opts out inline. Two fields shipped to npm with this
  hole; a rule is what stops the third.

## [0.5.1] — 2026-08-16

`GET /api/v1/audio` takes an optional `format`. **Patch, not minor**: the
parameter is optional and every existing request is answered exactly as before.

### Added

- **`GET /api/v1/audio?format=mp3` serves a derived rendition** of the audio
  instead of the canonical bytes, from
  `renditions/{originAppId}/{sourceCid}.{format}`. Responses carry the format's
  own content type and the same `immutable` caching as the canonical path.

  Why: Twilio's `<Play>` cannot decode webm/opus, and does not say so — it plays
  static. `format` is the read-path answer to that, and the canonical blob is
  never re-encoded, because its CID is what every record, blob ref, and dedup
  guarantee rides on.

  The format set is **closed** (`mp3` today). An unrecognised value is a `400`
  rather than a silent fall-through to the canonical audio: serving webm/opus to
  a caller that asked for mp3 is the exact failure this parameter exists to
  remove, and it is one that presents as silence rather than as an error.

  A format with no rendition stored is **transcoded on demand** when a
  transcode backend is configured, then served. Without one — a valid state — the
  response is a `404` with a message naming the format, distinct from the audio
  itself being absent, and the renditions that exist are the ones the per-tenant
  processing opt-in pre-warmed.

  The on-demand path is **bounded**: a `(cid, format)` pair costs one transcode
  ever, because the result is cached, and the backend refuses any pair whose
  source blob does not exist. The wait is bounded too — a transcode that does not
  finish inside the request's budget answers `404` and lands for the next
  request, rather than holding the connection open. That matters because the
  consumer this exists for is a Twilio `<Play>` fetch on a live call, where
  waiting is dead air.

## [0.5.0] — 2026-08-16

`GET /api/v1/audio` returns the audio instead of redirecting to it. **Minor
rather than patch**: the status code and response body of a public endpoint
change, which a client asserting on either will observe.

### Changed

- **`GET /api/v1/audio` streams the bytes (200) instead of 302-ing to a
  short-lived signed URL.** It also answers `206` with `Content-Range` for a
  single `bytes=` range, advertises `Accept-Ranges`, and is cached
  `public, max-age=31536000, immutable`.

  **Clients using `<audio src="…">` need no change** — a redirect and a direct
  response are equivalent there, and seeking gets better because range support
  is now ours rather than whatever the redirect target offered. Clients that
  assert on a `302`, read the `Location` header, or follow the redirect
  manually **do** need to change.

  Why: R2 bindings cannot mint presigned URLs, so the redirect had no
  implementation on the destination platform. Streaming is the better shape
  regardless — no credential to store, no expiry to tune, no second hop, free
  egress on R2, and `immutable` caching that a URL with a one-hour TTL could
  never claim. It also fixes a documented caveat: a browser `fetch()` of this
  endpoint never worked, because following the redirect needed CORS on the
  storage bucket.

- **`url` on `dev.antiphony.embed.audio#view` is now a stable URL to this
  service's audio proxy**, not a signed storage URL. It no longer expires, so a
  cached post view stays playable — previously the whole response was
  effectively short-lived because one field inside it was.

- The endpoint now accepts a **bare object path** as well as a full provider
  URL. Its own description always claimed this; only URLs actually worked.

### Added

- **`ANTIPHONY_PUBLIC_BASE_URL` — required.** The absolute base this deployment
  is reachable at (e.g. `https://api.antiphony.dev`). Post views embed a
  playback URL pointing back at this service, so without it a post carrying
  audio hydrates with no `embed`. Unset logs an error per hydration and degrades
  to "no audio" rather than failing the request.

### Removed

- **Six `/api/v1/system/*` endpoints**, all of them dead code with no caller:
  `POST /system/auth/mint-session-cookie`, `PUT /system/users/{uid}/bluesky-identity`,
  `POST /system/atproto/signin`, `GET|PUT|DELETE /system/atproto-state/{key}`,
  `GET|PUT|DELETE /system/atproto-session/{key}`, and
  `POST /system/rate-limit/check`.

  Each had been re-implemented in the one consuming app's own backend, which had
  also retired its last fallback path to these routes, so nothing called them.
  `POST /api/v1/system/process-audio` — a system-auth'd manual re-drive of the
  processing pipeline — is unaffected and remains the only `/system/*` route.

  Removed with them: `UserService`, the `UserDependencies` port and its Firebase
  binding, `getAdminAuth()`, and the last Firebase Auth usage in the service
  (`createCustomToken`, `createUser`, `deleteUser`, `createSessionCookie`).
  **Antiphony no longer stores a user record** — the `users`, `handles`, and
  `atproto_oauth_states` collections have no writer. Authorship remains the opaque
  `authorId` / `authorDid` facets on a post, unchanged.

  **Not a contract change on its own.** These routes were deliberately plain-Hono
  and never appeared in the OpenAPI document, so `openapi.json` and
  `openapi.surface.json` were byte-identical across the removal. It landed
  between `0.4.0` and `0.5.0` and shipped with `0.5.0`; it is recorded because
  endpoints were removed from the running service, which matters to an operator
  even when it is invisible to the documented surface. See
  [`specs/core-bff-boundary.md`](./specs/core-bff-boundary.md) § Surface disposition.

## [0.4.0] — 2026-07-18

The hydrated audio embed now describes the audio it actually plays. **Minor
rather than patch**: no field is added or removed, but the VALUE of two existing
fields can now differ from what the client uploaded, which a client caching them
would observe.

### Changed

- **`embed.durationMs` and `embed.waveform` on `dev.antiphony.embed.audio#view`
  may now describe the PROCESSED variant** rather than the original upload.
  `url` has resolved to the variant since `0.3.0`; duration and peaks previously
  did not, so a trimmed post returned the processed audio beside the original
  duration and the client's original peaks — a scrubber drawn from those sits
  out of alignment with the audio under it.

  The three fields now resolve together and always agree. In practice
  `durationMs` shrinks when `trim` completes (it removes leading and trailing
  silence) and `waveform` is replaced once the `waveform` stage is `ready`.

  **Clients that persisted `durationMs` at upload time should re-read it from
  the view** and treat the trio as a set rather than caching them independently.
  Clients that already read the view per render need no change.

  The record's own `embed.durationMs` / `embed.waveform` are unchanged and
  remain immutable — this is read-time resolution, not a rewrite. Posts with no
  processing requested are byte-for-byte unaffected.

- Peaks are served only while the `waveform` stage is `ready`. During a
  recompute the stage returns to `pending` and the view falls back to the
  record's original peaks, rather than serving peaks for the superseded variant.

## [0.3.2] — 2026-07-18

Derived artifacts now follow the audio they describe. **Additive only** — the
new field is optional, and the behaviour it governs is on by default because
the alternative is serving a transcript of audio nobody can hear.

### Added

- **`reprocess`** on the processing opt-in (`POST /api/v1/posts`,
  `PATCH /api/v1/posts/{postId}`). Optional, **defaults to `true`**. When a
  byte-mutating stage (`denoise`, later `trim`) completes, every derived
  artifact that already exists — the transcript, later the waveform peaks —
  describes superseded audio, so it is marked `pending` again and recomputed
  against the new variant in the same pass. Send `reprocess: false` to keep
  the existing artifact instead and not pay to regenerate it.

### Changed

- A stage returning to `pending` after having been `ready` is now reachable in
  practice. This was already documented as normal rather than a regression;
  clients that treat any `pending` stage as "still working" need no change.
  Recompute cannot cascade — no byte-mutating stage reads a derived artifact.

## [0.3.1] — 2026-07-18

Groundwork for the [enrichment pipeline](./specs/enrichment-pipeline.md): the
processing state model widens from two stages to four. **Additive only** — no
stage runner is wired yet, so `trim` and `waveform` resolve to `skipped` on
every deployment until later steps land.

### Added

- **Two new processing stages** on the opt-in request (`POST /api/v1/posts`,
  `PATCH /api/v1/posts/{postId}`) and the per-stage status on the post view:
  **`trim`** (byte-mutating — strips leading/trailing silence) and
  **`waveform`** (derived — computes peaks over the processed audio). Both are
  optional and default off, like the existing two.
- A multi-stage request now documents its running order:
  **denoise → trim → (transcribe, waveform)**. Byte-mutating stages compose
  into a single processed variant before the derived stages read it. Request
  stages individually to override.

### Migration

> **Only affects a deployment that ran audio processing before this release.**
> If yours never wired a provider, it has no affected records and there is
> nothing to do — the script below will tell you so.

The `denoisedBlobCid` → `processedBlobCid` rename **has no automatic upgrade
path, and its failure mode is silent.** `AudioPostRecordSchema` no longer
declares the old key and Zod strips unknown keys without erroring, so on an
affected deployment nothing throws: every already-denoised post quietly
reverts to serving its **original, un-denoised audio**, and the cleaned blob is
orphaned in storage. No log line, no failed stage.

Run the one-shot migration after deploying:

```bash
# report only, writes nothing (default)
npm run migrate:processed-blob-cid -w @antiphony/core-api

# perform the migration
npm run migrate:processed-blob-cid -w @antiphony/core-api -- --apply
```

It is idempotent, batched, and needs the same credentials as the server.

### Changed

- **`@antiphony/shared` → 0.5.0** (package axis, not the contract): the stored
  `ProcessingState.denoisedBlobCid` is renamed **`processedBlobCid`** — one
  variant CID for the composed output of every byte-mutating stage, rather
  than a denoise-specific field. Breaking for type consumers reading that
  field; **not** a contract change, as it is storage-layer and never appeared
  on the view. Adds `processedDurationMs` and `waveformPeaks` alongside it, for
  variant values whose record-side counterparts (`embed.durationMs`,
  `embed.waveform`) sit inside the immutable record CID.
- Post-view playback now resolves to the processed variant whenever one exists,
  rather than specifically when `denoise === 'ready'`. Same behavior today;
  correct once a second byte-mutating stage can produce the variant.

## [0.3.0] — 2026-07-11

The **legacy-cruft sweep**: finishes what the 0.2.0 core-surface trim started
by removing the Vox Pop-era leftovers the route removal left behind — in the
audio proxy, the shared contract package, and the identity-stub write path.
Breaking only for paths/exports that nothing on the current surface produces.

### Removed

- **BREAKING — legacy storage prefixes on the audio proxy.** `GET /api/v1/audio`
  now serves only the content-addressed blob namespace (`blobs/{originAppId}/{cid}`).
  The Vox Pop-era `audio/`, `prompts/`, and `replies/` prefixes — and the
  Firestore `prompts`-existence check on `replies/` paths — are gone; those
  layouts were never written by this service.
- **`@antiphony/shared` profile leftovers** (published as **0.4.0** — the
  profile/identity trim scoped in `specs/core-bff-boundary.md`):
  `UserRecordSchema`/`UserRecord`, `UpdateProfileRequestSchema` (its
  `PATCH /users/me` endpoint was removed in 0.2.0), and the `httpsUrl` helper
  they used. `COLLECTIONS` no longer maps `dev.antiphony.actor.profile` to a
  Firestore collection — the lexicon is portable-schema-only, per
  `specs/core-bff-boundary.md` (core never stores actor profiles).
- **Identity-stub social fields.** `ensureUserStub` no longer writes a
  `stats: { followers, following, prompts }` block (written-but-never-read
  Vox Pop social metadata), and the atproto-signin failure cleanup no longer
  deletes a `prompts/inbox_{uid}` doc nothing creates. `UpdateProfileDto`
  shrank to the fields the signin flow actually writes (`handle`,
  `displayName`).
- **Unused `rss-parser` dependency** in `apps/core-api` (Vox Pop RSS-ingestion
  leftover).

### Docs

- API overview rewritten to the real surface: `/posts` + `/audio` only, the
  removed `/actors` / `/users` / `/atproto` / `/resolve` sections dropped, and
  auth documented as service-token-only (the stale Firebase end-user-token
  path is gone).
- `lexicons/overview.md` + `@antiphony/shared` README: `actor.profile` is
  explicitly lexicon-only (no core storage); README subpath list matches the
  modules that actually ship.
- `apps/reference` updated for the 0.2.0 author shape (`authorId` instead of
  the removed hydrated `author`).

## [0.2.0] — 2026-07-06

The **core-surface trim**: Antiphony becomes a headless store for
AT-Protocol-shaped audio posts + audio hygiene. User/profile/identity
management moves to the calling app (a BFF); the core holds no user data. This
is a breaking contract change staged in place under `/api/v1/` — tolerable
because there are no external consumers yet (see
[`specs/core-surface.md`](./specs/core-surface.md)).

### Removed

- **Leaf identity routes** — `GET /api/v1/resolve/{handle}` (handle directory is
  BFF-owned) and `POST /api/v1/atproto/disconnect` (per-user identity mgmt is
  BFF-owned).
- **Actors surface** — `POST /api/v1/actors/register` and
  `GET /api/v1/actors/{actorId}`, plus the whole actor↔DID registration vertical
  (`ActorIdentityService`, its Firestore binding, and the shared
  `ActorIdentity` types). The acting DID is asserted **per request** via
  `X-Antiphony-Acting-Actor-Did`, not registered.
- **Users surface** — the account/profile family: `GET /api/v1/users`,
  `/users/handles`, `GET|PATCH|POST /api/v1/users/me` (+ `/me/delete`,
  `/me/handle`, `/me/handle/available`), `GET /api/v1/users/{handle}`, and
  `/{handle}/profile`.
- **Public-profile projection** — `getAuthorsByIds` and the profile-read methods
  (`getUserData`, `getUserDataByUid`, `getUsersByIds`), the `CoreServices`
  aggregate, and the shared `ProfileView*` types + `PublicProfileDto`. The core
  now stores and returns zero user-profile data.

### Changed

- **BREAKING — post-view author shape.** `AudioPostView.author` (a hydrated
  `ProfileViewBasic`) is replaced by opaque references: `authorId` (the app's own
  user id) and optional `authorDid` (present only when the caller asserted one).
  The core performs no profile lookup; the BFF hydrates display identity by
  joining on `authorId`.
- **BREAKING — auth is service-token-only.** The inherited Firebase ID-token /
  session-cookie verification path was removed. Every caller is an application
  presenting `Authorization: Bearer <service-token>`; the acting end user is
  asserted via `X-Antiphony-Acting-Actor`.
- **BREAKING — reads require a service token.** `GET /api/v1/posts/{postId}` and
  `GET /api/v1/posts/{postId}/replies` now return `401` without a token: the
  credential must establish *which* tenant is being read. The ambiguous
  `ANTIPHONY_ORIGIN_APP_ID` default-tenant fallback was removed. The audio
  playback proxy (`GET /api/v1/audio`) stays anonymous by design — it is
  capability-based (allowlisted content-addressed paths → short-lived signed
  URLs).

### Docs

- OpenAPI `info` narrative rewritten to describe service-token + acting-actor
  auth (dropped the stale Firebase / `POST /api/v1/auth/session` language); the
  `Users` and `Auth` tags were dropped.
- `lexicons/overview.md`: corrected the `at://` URI-authority note to the
  app-DID authority (Model B).
- `specs/core-bff-boundary.md`: reconciled its "Actors stays in core" position,
  superseded by `core-surface.md`.

## [0.1.0]

Initial contract inherited from the `vox-pop-core-api` fork.
