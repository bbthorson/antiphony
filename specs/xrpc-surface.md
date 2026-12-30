# XRPC as Antiphony's API

**Status:** proposal, 2026-10-11. Direction set by Brad on 2026-10-11: **XRPC-first is the end
state, switched at 1.0.** Every Antiphony operation becomes a lexicon method under `/xrpc/*`,
the apps move onto clients generated from those lexicons, and REST (`/api/v1/*`) is deprecated
once they have. Until 1.0 the apps stay on REST. This spec designs the full surface and lists
what is still undecided (§6) and where the wider strategy isn't settled yet (§7).

**Builds on:** [`xrpc-and-atproto-lex-strategy.md`](./xrpc-and-atproto-lex-strategy.md) (the
adapter and lexicon tooling that exist), [`cross-repo-design.md`](./cross-repo-design.md) §2,
[`api-versioning.md`](./api-versioning.md), [`service-auth.md`](./service-auth.md),
[`spaces.md`](./spaces.md).

## 1. Why, and why at 1.0

- **Antiphony is a platform for atproto developers.** They expect lexicons and XRPC, and
  `@atproto/lex` can generate a typed client for any lexicon-described API. One surface, defined
  once, replaces two hand-written clients (Vox Pop's and Bardcast's) and a REST/XRPC pair.
- **Lexicons are meant to be stable.** The Lexicon spec asks for a new method rather than a
  breaking change to a published one. Antiphony was at contract 0.8.0 when this was written (0.10.9 as of 2026-11-11) and still breaks
  in minor versions (spaces, then the author segment in 0.9.0, then deletion in 0.10.0). REST has `/api/v1/` and 0.x semver to
  absorb that; lexicons don't. So the surface is built out now, and frozen and adopted at 1.0.

> **Update 2026-11-11 (Brad): build XRPC-first from now, not only at 1.0.** New operations
> are written lexicon-first: the lexicon, the XRPC handler, and a REST twin over the same
> code. Existing calls stay on REST until 1.0. Two decisions below are settled with it:
> **D-1 (a)**, lexicons are edited in place until they are published at 1.0; and **D-10**,
> lists answer a named array plus `cursor`, absent on the last page. The first methods built
> this way are `dev.antiphony.audio.listRemotePosts` and `getRemotePosts` (contract 0.10.7),
> which makes seven methods, not the five §2 counts. §3.1's inventory predates remote posts,
> the DID registry and deletion, and still needs rows for them.
>
> *Later the same day (0.10.8):* `dev.antiphony.tenant.getStats`, and the six remaining
> remote-post operations as XRPC methods (`registerPost`, `getRemotePost`, `getRemoteThread`,
> `reprocessRemotePost`, `unregisterPost`, `recheckRemoteSpace`), make fourteen. Those six were
> REST routes first, so they are XRPC twins over the routes' code rather than lexicon-first
> methods with a REST twin; they add no REST surface. §3.1 now includes rows for remote posts,
> deletion, and the DID registry.

## 2. What exists

- **Nineteen methods** in `apps/core-api/src/adapters/inbound/xrpc/` (five when this was written):
  for hosted posts, `dev.antiphony.audio.getPost`, `getPosts`, `getThread`, `listPosts`, `getPlaybackUrl` (queries),
  `createPost`, `reprocessPost`, `uploadAudio`, `deletePost` and `eraseAuthor` (procedures); for remote posts, `getRemotePost`,
  `getRemoteThread`, `listRemotePosts`, `getRemotePosts` (queries), `registerPost`,
  `reprocessRemotePost`, `unregisterPost` and `recheckRemoteSpace` (procedures);
  `dev.antiphony.tenant.getStats`; and public `dev.antiphony.server.describeServer`. Lexicons in `lexicons/dev/antiphony/`, shared shapes in each
  namespace's `defs.json`.
- **Contract discipline:** each method touches a lexicon, a Zod schema and a handler together.
  `npm run test:lexicons` validates the documents against `@atproto/lex-document`, and the parity
  test in `@phonicfactory/antiphony-shared` holds the Zod schemas to them.
- **Auth:** every tenant method requires a **service token**, the same middleware as REST
  (`describeServer` is public). `getPost` and `getThread` accept three tiers (D-2): a tenant
  service token (full tenancy access, including spaces), an ATProto inter-service JWT
  (`Authorization: Bearer <jwt>`, verified against `iss`'s `#atproto` key with `aud` = Antiphony's
  service DID and `lxm` = method NSID, flat posts only, rate-limited per `iss` per D-13), or no
  credential (anonymous public read of flat posts only, rate-limited per IP). The hosted-post
  writes (`createPost`, `reprocessPost`, `uploadAudio`) and `listPosts` require an acting actor;
  deletion, the remote-post methods and `getStats` are tenant-level.
- **Errors:** `{ error, message }`. A domain code a lexicon declares by name is emitted by that
  name: `ReplyCidMismatch`, `PostDeleted`, `SpacesUnavailable`, `SpaceNotEmpty`, `InvalidCursor`,
  the DID-registry codes, and the ten `Remote…` errors (`xrpc/errors.ts`,
  `SYMBOL_BY_CODE`). Anything else gets a symbol from its HTTP status (`InvalidRequest`,
  `AuthenticationRequired`, `Forbidden`, `RecordNotFound`, `Conflict`, `Gone`, `PayloadTooLarge`,
  `RateLimitExceeded`, `ServiceUnavailable`, `InternalServerError`).
- **Gaps against REST:** `createPost` answers a StrongRef `{ uri, cid }` where REST answers
  `{ postId }`. (Both `createPost` and `uploadAudio` honour `Idempotency-Key` like REST, §4.3.)
  Spaces and the DID registry have no XRPC methods yet.
- **Antiphony publishes a DID document, but accepts nothing signed with it.**
  `https://api.antiphony.dev/.well-known/did.json` serves `did:web:api.antiphony.dev` with an
  `#atproto` P-256 key and an `#antiphony_audio` service entry once `ANTIPHONY_SERVICE_SIGNING_KEY`
  and `ANTIPHONY_SERVICE_PUBLIC_KEY` are set (a 404 until then). Accepting atproto service auth
  is still not built, so the key is not yet used for anything.

## 3. The method inventory

### 3.1 Antiphony's own methods (`dev.antiphony.*`)

| Method | Type | Replaces | Auth tier (§4.1) | State |
| :--- | :--- | :--- | :--- | :--- |
| `dev.antiphony.audio.getPost` | query | `GET /posts/{id}` | tenant; public for flat posts (D-2) | exists |
| `dev.antiphony.audio.getPosts` | query | none, XRPC-only (a fan-out of `getPost`) | tenant; acting actor optional | exists (0.12.4); the local twin of `getRemotePosts`, up to 25 ids, missing ones left out |
| `dev.antiphony.audio.getThread` | query | thread reads | tenant; public for flat posts | exists |
| `dev.antiphony.audio.listPosts` | query | `GET /posts` (`kind`, `rootAuthor`, cursor) | tenant + acting actor | exists |
| `dev.antiphony.audio.listReplies` | query | `GET /posts/{id}/replies` | tenant | new, or folded into `getThread` (D-6) |
| `dev.antiphony.audio.createPost` | procedure | `POST /posts` | tenant + acting actor | exists; honours `Idempotency-Key` (D-5, built) |
| `dev.antiphony.audio.reprocessPost` | procedure | `PATCH /posts/{id}` | tenant + acting actor | exists |
| `dev.antiphony.audio.deletePost` | procedure | `DELETE /posts/{id}` ([`deletion.md`](./deletion.md)) | tenant | exists |
| `dev.antiphony.audio.eraseAuthor` | procedure | `POST /authors/{authorId}/erase` ([`deletion.md`](./deletion.md)) | tenant | exists |
| `dev.antiphony.audio.uploadAudio` | procedure, binary input | `POST /audio/upload` | tenant + acting actor | exists (D-7, raw body + `Idempotency-Key`) |
| `dev.antiphony.audio.getPlaybackUrl` | query | URL minting | tenant | exists |
| `dev.antiphony.audio.getAudio` | query, binary output | `GET /audio` (proxy) | capability (signed URL) | new, or stays a plain media route (D-8) |
| space management | procedure / query | `PUT`/`GET /spaces/{type}/{skey}` | tenant | new (D-9) |
| DID registry | procedure / query | `PUT`/`GET`/`DELETE /dids/{did}`, `GET /dids` ([`did-plc-and-multi-did-tenancy.md`](./did-plc-and-multi-did-tenancy.md)) | tenant | new |
| `dev.antiphony.tenant.getStats` | query | `GET /stats` ([`tenancy-stats.md`](./tenancy-stats.md)) | tenant | exists |
| `dev.antiphony.tenant.getProcessingHealth` | query | none, XRPC-only ([`processing-health.md`](./processing-health.md)) | tenant | exists (0.12.1) |
| `dev.antiphony.tenant.redriveProcessing` | procedure | none, XRPC-only ([`processing-health.md`](./processing-health.md)) | tenant | exists (0.12.1) |
| `dev.antiphony.audio.registerPost` | procedure | `PUT /remote-posts` ([`audio-service-mode.md`](./audio-service-mode.md)) | tenant | exists (0.10.8); always 200, where REST tells 201 from 200 |
| `dev.antiphony.audio.getRemotePost` | query | `GET /remote-posts?uri=` | tenant | exists (0.10.8) |
| `dev.antiphony.audio.getRemoteThread` | query | `GET /remote-posts/thread?root=` | tenant | exists (0.10.8); `{ root?, replies, cursor? }` |
| `dev.antiphony.audio.listRemotePosts` | query | `GET /remote-posts/list` (its twin) | tenant | exists (0.10.7) |
| `dev.antiphony.audio.getRemotePosts` | query | `GET /remote-posts/batch` (its twin) | tenant | exists (0.10.7) |
| `dev.antiphony.audio.reprocessRemotePost` | procedure | `PATCH /remote-posts?uri=` | tenant | exists (0.10.8); the URI in the body |
| `dev.antiphony.audio.unregisterPost` | procedure | `DELETE /remote-posts?uri=` | tenant | exists (0.10.8) |
| `dev.antiphony.audio.recheckRemoteSpace` | procedure | `POST /remote-posts/recheck` | tenant | exists (0.10.8) |
| `dev.antiphony.server.describeServer` | query | `GET /` service info | public | exists |

Inputs and outputs reuse `defs.json` (`postView`, `threadView`, `embed` views, `spaceKey`).
Lists use `limit` + `cursor` and answer `{ items, cursor? }` (D-10).

### 3.2 Protocol methods Antiphony serves (spaces Phase 3)

*Replaced 2026-11-01:* Antiphony won't be a space host ([`audio-service-and-groups.md`](./audio-service-and-groups.md)
G2), so it serves none of the `com.atproto.space.*` methods. The list stays as the inventory to
revisit if that changes. In the November 12 alpha's names
([`spaces-beta-readiness.md`](./spaces-beta-readiness.md)) it is: `authorizeSpaceSync`,
`getRecord`, `listRecords`, `getBlob`, `listBlobs`, `getLatestCommit`, `getRepo`,
`listWriters`, `listRepoOps` and `getSpace`, with inbound `notifyRepoUpdate`. Their auth is the
protocol's (space credentials, service auth), which is why §4.1 needs more than one tier.

### 3.3 Methods Antiphony calls

As a space reader (audio-service mode Phase C, built): `com.atproto.space.authorizeSpaceSync`
at a space authority's host, and `com.atproto.space.getRecord` / `getBlob` at each writer's
PDS ([`audio-service-mode.md`](./audio-service-mode.md) §4.2). Tenants that manage spaces
implement `com.atproto.managedspace.checkAccess`, which the space's host calls, not Antiphony;
a helper for it belongs in the client package (§5).

## 4. Cross-cutting design

### 4.1 Auth tiers

| Tier | Who | Credential | Methods |
| :--- | :--- | :--- | :--- |
| **Tenant** | Vox Pop, Bardcast, any app with an account | today a service-token bearer; later the app DID's signed service auth (`X-Antiphony-Service-Auth`, now observation-only) | everything in §3.1 |
| **Acting actor** | the tenant's end user, asserted by the tenant | `X-Antiphony-Acting-Actor` (+ `-Did`) on top of the tenant tier | procedures, viewer-scoped reads |
| **Public** | anyone | none | reads of flat (public) records, `describeServer` |
| **atproto service** | another atproto service (AppView, PDS proxying for a user) | atproto inter-service JWT: `iss` a DID, `aud` Antiphony's DID, `lxm` the method | public reads, later anything a tenant delegates |
| **Space credential** | a third-party app reading a space | `Atproto-Space` credential with an HTTP message signature | §3.2 reads |

The tenant tier's acting-actor headers are Antiphony-specific; a generated client needs them
modelled (D-4).

### 4.2 Errors

Each lexicon declares its method's named errors (`errors: [{ name }]`), and the handler emits
those names, not a status-derived symbol: `AudioPlacement`, `SpaceNotFound`,
`SpacesUnavailable`, `ParentNotFound`, `IdempotencyConflict`, and so on, each mapped from today's
REST `code`. The status-derived symbols stay the fallback. Every XRPC error also carries the
`requestId` in a response header, since the body has no slot for it.

### 4.3 Idempotency

`createPost` accepts an `Idempotency-Key` header with REST's semantics, so a retried write
can't double-post: the same key from the same actor replays the stored `{ uri, cid }`, a
duplicate while the first is in flight answers 409 `Conflict`, and the claim is released when
no post was created (a validation failure or a thrown service error) so a corrected retry is
not locked out. **Built** for `createPost`; `uploadAudio` has no XRPC method yet and takes it
when it gets one.

The claim/save/release sequence is `lib/idempotent-create.ts`, called by both the REST and the
XRPC create handlers. A stored key is scoped by tenant, actor and key only, so the XRPC
handler passes a scope (its NSID): the same key sent to both surfaces by one actor claims two
records and never replays REST's `{ postId }` envelope as an XRPC body or the reverse. REST
passes no scope, so its stored ids are unchanged. As on REST, a replay is not checked against
the retry's payload. Headers aren't part of a lexicon, so the client package sets it (D-5).

### 4.4 Upload

`uploadAudio` takes the raw audio as the request body (`input.encoding: audio/*`) rather than
multipart, as `com.atproto.repo.uploadBlob` does, with an optional space as query parameters
(`spaceType`, `skey`). Limits as today: 25 MB.

### 4.5 Playback

A browser's `<audio src>` can't send auth headers, so playback stays a capability URL: signed
`exp` + `sig` for audio in a space, the bare content address for public audio. Whether that URL
is an XRPC method (`getAudio`, binary output) or remains a plain media route is D-8. Range
requests and `format=mp3` must keep working either way.

### 4.6 Versioning

Lexicons don't version; a breaking change is a new method name. Until 1.0, Antiphony needs a way
to keep changing shapes without publishing broken promises (D-1). At 1.0 the lexicons freeze,
and from then on a breaking change is a new NSID (`createPostV2` style), never an edit. The
OpenAPI contract version keeps describing REST until REST is removed.

### 4.7 Publication and discovery

- **Lexicon resolution:** the `dev.antiphony` authority is `antiphony.dev`. Publishing makes the
  schemas resolvable through a `_lexicon` DNS record pointing at a DID whose repo holds
  `com.atproto.lexicon.schema` records. Antiphony is not a PDS, so that repo needs a home (D-3).
- **Antiphony's service DID:** the `did:web:api.antiphony.dev` document now exists
  (`/.well-known/did.json`, with an `#atproto` signing key and an `#antiphony_audio` service
  entry). It is what atproto service auth is addressed to, and what lets a user's PDS proxy calls
  to Antiphony (`atproto-proxy: did:web:api.antiphony.dev#antiphony_audio`). Neither is built:
  accepting atproto service auth and public reads are still open under D-2.
- **Tenant discovery:** tenants' DID documents already name Antiphony as `#atproto_space_host`.
  Whether they also advertise an XRPC service entry is open
  ([`xrpc-and-atproto-lex-strategy.md`](./xrpc-and-atproto-lex-strategy.md) Phase 3).

### 4.8 One source of truth

Today Zod is the runtime validator and lexicons are held to it by a parity test. With XRPC as
the API, the lexicon becomes the source and Zod the runtime check derived or tested against it
(D-11). Docs follow: the API reference is generated from lexicons instead of OpenAPI (D-12).

## 5. Rollout

| Phase | What | Gate |
| :--- | :--- | :--- |
| **A. Foundations** | Decide D-1 to D-4; Antiphony's DID document; named errors (§4.2); idempotency on `createPost` | none |
| **B. Full surface** | `listPosts`, `listReplies` (or `getThread` paging), `uploadAudio`, space management, `describeServer`; public reads for flat posts | A |
| **C. Client** | `@phonicfactory/antiphony-client` (`packages/client`, built: all 19 XRPC methods, acting-actor headers, `Idempotency-Key`, ES256 service-auth signer, and `com.atproto.managedspace.checkAccess` helper). Vox Pop and Bardcast adopt it behind their existing gateway seams, calling XRPC | B |
| **D. 1.0** | Freeze the lexicons, publish them (§4.7), switch the docs to lexicons, mark REST deprecated with a removal date | C, and the contract changes in flight (author segment, reply placement) landed |
| **E. Remove REST** | Delete `/api/v1/*` except whatever D-8 keeps for media | D, both apps off REST |

Phase 3 of spaces (§3.2) runs alongside B–D and shares A's auth work.

## 6. Decisions still to make (XRPC)

| # | Decision | Options | Lean |
| :--- | :--- | :--- | :--- |
| D-1 *(settled 2026-11-11: a)* | **Pre-1.0 change policy for lexicons** | (a) edit in place while unpublished and with no external consumers; (b) an `unstable` sub-namespace renamed at 1.0; (c) version suffixes from the start | (a): nothing resolves our lexicons yet, so editing is still honest; publish only at 1.0 |
| D-2 *(built: public reads of flat posts + ATProto inter-service JWT on `getPost` and `getThread`)* | **Public and service-authenticated reads** | keep every method tenant-only; open public reads of flat posts; also accept atproto service auth | open public reads and service auth: otherwise "XRPC for the protocol" is not true |
| D-3 | **Where the `dev.antiphony` lexicon repo lives** | a small PDS account for `antiphony.dev`'s DID; a hosted PDS; don't publish | a hosted PDS account (no infra to run), at 1.0 |
| D-4 | **Acting actor in the protocol shape** | keep custom headers (client sets them); move into each procedure's input; express as a signed claim inside service auth | keep headers until signed service auth is the credential, then fold the actor into the JWT |
| D-5 | **Idempotency on XRPC writes** | `Idempotency-Key` header; an input field (`clientRequestId`); none | **Settled: header, matching REST. Built for `createPost`.** |
| D-6 | **Replies: `listReplies` or paged `getThread`** | separate list method; `getThread` with cursor only | `getThread` already pages; add `listReplies` only if the apps need flat reply lists by filter |
| D-7 | **Upload encoding** | raw body (uploadBlob style); multipart | raw body |
| D-8 | **Playback bytes** | an XRPC binary query; keep a plain media route | keep a media route (it's a capability URL consumed by `<audio>`, not an API call); XRPC mints it |
| D-9 | **Space management names** | `com.atproto.space.createSpace`/`updateSpace`/`getSpace` (with a `personalspace`, `memberspace` or `managedspace` policy) for tenants too; `dev.antiphony.space.putSpace`/`getSpace` | the protocol's names, if their inputs fit tenant needs (policies as `$type` objects); else `dev.antiphony.space.*`. *2026-11-14:* `simplespace` is gone from the protocol; see `spaces-beta-readiness.md`. |
| D-10 *(settled 2026-11-11: named arrays)* | **List output shape** | `{ items, cursor? }`; atproto-style named arrays (`{ posts, cursor }`) | named arrays, the atproto convention |
| D-11 | **Source of truth for shapes** | lexicons generate Zod; Zod stays hand-written with the parity test; validate with `@atproto/lex` at runtime | keep hand-written Zod plus parity until 1.0, then generate |
| D-12 *(built: generated lexicon reference at `/lexicons/reference/`, alongside OpenAPI)* | **API docs** | generate from lexicons; keep OpenAPI for REST until removal | both until E, lexicon docs primary from D |
| D-13 *(built: `readCallerKey` in `middleware/rate-limit.ts`)* | **Rate limits for non-tenant callers** | per IP; per `iss` DID; per space credential | per `iss` for service auth, per IP for public |
| D-14 | **Deprecation window for REST** | fixed date after D; when both apps are off it | when both apps are off it, plus a published date for any third-party tenant |

## 7. Where the wider strategy isn't settled

Collected from the 2026-10-11 design review, beyond XRPC:

**Protocol and identity**
1. **When Phase 3 starts.** Gated on the spaces alpha settling or a second app needing to read a
   space. Neither has a date.
2. **Who hosts Bardcast's app records** (seats, actions, chapters) for third-party readers:
   Bardcast as repo host, or Antiphony generalized beyond `dev.antiphony.*`.
3. **Holding keys:** how Antiphony stores each authority's `#atproto_space` key and the org DIDs'
   operational keys on Workers, and how rotation works.
4. ~~**`did:web` drift detection** ([#117](https://github.com/phonicfactory/antiphony/issues/117)) is a
   requirement with no implementation.~~ Built (#211): each tenant's DID document is hashed
   against an acknowledged baseline (`ANTIPHONY_APP_DID_DOC_HASHES`), checked at deploy and hourly.
5. **NSID roots and their DNS:** `game.bardcast` is still a placeholder and is sealed into every
   campaign URI; `audio.voxpop` and `dev.antiphony` need DNS control and, at publication,
   `_lexicon` records.
6. **Deletion under federation** and **verifiability before Phase 3** (no signed commits yet) are
   deferred to "before the first export" with no plan.

**Product and policy**
7. **What an org gets on export:** replies with opaque ids only, or Vox Pop's id map too.
8. **Paid DID claims:** whether claiming an org's DID is part of a paid tier.
9. **Org handles on Bluesky:** posting from an org's own handle needs a PDS account per org.
10. **Can a replier hear their own reply** through Vox Pop.
11. **Consent copy** on the capture surface ("your reply goes to Acme's team") gates opening any
    org's replies to its members, and isn't written.
12. **Third-party tenants:** there is no self-serve signup; whether outside developers can become
    tenants, and on what terms, decides how much of §4.1's tenant tier needs hardening.
13. **The staff org's DID:** the master account's DID now, a minted one once org minting exists.

**Shared code**
14. **`@phonicfactory/antiphony-client` scope:** what moves in from Vox Pop's and Bardcast's clients, and
    whether the fake Antiphony for tests ships with it.
15. ~~**`@phonicfactory/antiphony-shared` 0.9.0** is unpublished; Bardcast waits on it.~~ Published 2026-10-11.

**Implementation owed before any kept post:** the author segment (D8), replies placed in a
space under a flat parent, and the parent-CID check were all built in contract 0.9.0
(2026-10-11). Bardcast's placeholder CID is Bardcast's to fix; Antiphony now refuses it.
