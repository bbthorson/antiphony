# API & Docs Versioning

**Status:** Decided 2026-07-05; **implemented**. The single-source-of-truth rule
and the changelog are in place — this doc is now the standing policy, not a
proposal. Reviewed 2026-07-18 against the enrichment-pipeline work.

## Decision

Antiphony versions on two independent axes:

1. **URL major version — `/api/v1/`.** The path segment is the *major* version
   and the compatibility contract. It changes to `/v2` **only** for a hard,
   non-additive break that cannot be staged in place. Additive changes (new
   endpoints, new optional fields) and clarifications never move it.

2. **Contract version — OpenAPI `info.version` (semver).** Tracks the shape of
   the surface *within* a URL major. It is the number rendered in the docs API
   reference and returned by the root service-info endpoint.

### Single source of truth

**Rule:** the API contract version is defined **once** — in
`apps/core-api/src/lib/openapi-info.ts` → `OPENAPI_INFO.version` — and every
other consumer imports it rather than re-typing the literal. When the contract
version changes, it changes there only, and `gen:openapi` propagates it to
`openapi.json` (which `openapi-surface.test.ts` and the docs build then pick up).

**Implemented.** `app.ts` imports `OPENAPI_INFO` for both the root `/`
service-info payload and the `/openapi.json` document; there is no second
literal to drift.

`package.json` versions track *package* releases and are **allowed to differ**
from the API contract version — do not conflate them, and do not "fix" the
divergence. For example, `@phonicfactory/antiphony-shared` (at `0.14.1`) and `@phonicfactory/antiphony-capture-kit`
(at `0.1.0`) track their own release lines while the contract sits at `0.10.9` and
internal packages sit at `0.1.0`. That is correct: a package bump for an export
or dependency change is a different event from a breaking *contract* change.
The two lines briefly agreed at `0.9.2` by coincidence: the contract reached it
with a documentation fix, and the package with a build-tool change (tsup →
tsdown) that left its exports unchanged.

### Pre-1.0 semantics (we are here)

While `0.x`:

- **Breaking** change to the contract (removing/renaming an endpoint or field,
  tightening a type) → bump **minor** (`0.1.0` → `0.2.0`).
- **Additive** change (new endpoint, new optional field) or **fix/clarification**
  → bump **patch** (`0.1.0` → `0.1.1`).

At `1.0` we adopt strict semver (breaking → major, and a `/v2` path if the break
is non-additive).

### History

Neither break so far has introduced `/v2` — both were staged in place under
`/api/v1/`, tolerable because there are no external consumers yet.

| Contract | Change |
| :--- | :--- |
| `0.1.0` | Initial contract inherited from the `vox-pop-core-api` fork. |
| `0.2.0` | The [core-surface trim](./core-surface.md) — endpoint removals + the breaking post-view author shape. |
| `0.3.0` | The legacy-cruft sweep (`CHANGELOG.md` has the detail). |
| `0.4.0` | Post-view `durationMs`/`waveform` resolve to the processed variant — a meaning-only change, which is why it is minor. |
| `0.5.0` | `GET /api/v1/audio` streams bytes instead of 302-ing to a signed URL. |
| `0.5.1` | `GET /api/v1/audio` takes an optional `format` for derived renditions. Additive, so patch. |
| `0.6.0` | URL fields (`embed.audio#view.url`, `actor.profile.rssFeed`) restricted to the `http`/`https` schemes. A tightening, so minor. |
| `0.7.0` | Request string/body bounds on `POST`/`PATCH /api/v1/posts`, and timestamps narrowed to strings (no legacy object or epoch-number forms). Both tightenings, so minor. |
| `0.8.0` | atproto spaces: the spaces API, uploads and posts into a space, and signed, expiring playback for that audio. Additive, but the audio proxy now refuses unsigned private audio, so minor. |
| `0.9.1` | XRPC `createPost` declares the `Forbidden` it already answered, and a create whose post id another tenant holds fails instead of reporting a post it didn't store. A clarification and a fix, so patch. |
| `0.9.0` | The 2026-10-11 decisions: a space URI's author segment is the authority's DID, reply StrongRef CIDs must match the stored records, and a reply to a flat post may name a space. The first two are breaking, so minor. |
| `0.9.2` | URL fields declare `format: uri` again (lost in the zod 4 migration), and the post-read, create and `Audio` tag descriptions stop calling the streaming proxy a signed URL. Documentation of unchanged behaviour, so patch. |
| `0.10.0` | Deletion ([`deletion.md`](./deletion.md)): delete and erase routes, additive; a deleted post reads `410`, and a kept reply's parent StrongRef may no longer resolve. Both change what existing reads can return, so minor. |
| `0.10.1` | `spaceAuthor` on post create ([`audio-service-and-groups.md`](./audio-service-and-groups.md) G5): a member's own post in a space carries their DID in its author segment. A new optional field, defaulting to the old behaviour, so patch. |
| `0.10.2` | `PUT`/`GET /api/v1/dids`: a tenant registers DIDs it acts for besides its app DID, custody proven first ([`did-plc-and-multi-did-tenancy.md`](./did-plc-and-multi-did-tenancy.md) §3). New routes, so patch. |
| `0.10.3` | Posts and spaces under a registered DID: `authority` on post create, `?authority=` on spaces, `spaceAuthority` on upload, `DELETE /api/v1/dids/{did}` ([`did-plc-and-multi-did-tenancy.md`](./did-plc-and-multi-did-tenancy.md) §3). All optional and defaulting to the app DID, so patch. |
| `0.10.4` | Remote posts ([`audio-service-mode.md`](./audio-service-mode.md), Phase A): `/api/v1/remote-posts` routes, `uri` on every `stage.settled` webhook, and the `remote.gone` and `remote.changed` webhooks. New routes and an added field, so patch. |
| `0.10.6` | Remote posts read on a delegation ([`audio-service-mode.md`](./audio-service-mode.md), Phase C): `delegationToken` and `clientAttestation` on registration, `POST /api/v1/remote-posts/recheck`, the `remote.recheck_requested` webhook, `recheck` as a `deletionCheck` value, and 403 `REMOTE_DELEGATION_REFUSED`. New optional fields, a new route and event, and one more value in a response enum, so patch. `@phonicfactory/antiphony-shared` 0.13.0 carries Phases B and C. |
| `0.10.5` | Remote posts in spaces ([`audio-service-mode.md`](./audio-service-mode.md), Phase B): `remoteSpace` on upload, space-record URIs with `record` and `bytesFrom` on registration, `space` / `verified` / `deletionCheck` on `RemotePostView`, and visibility by reference in place of 409 `REMOTE_BLOB_PRIVATE`. Optional fields, added view fields and a refusal lifted, so patch. |
| `0.10.7` | Listing remote posts: `dev.antiphony.audio.listRemotePosts` and `getRemotePosts`, each an XRPC query with a REST twin (`GET /api/v1/remote-posts/list` and `/batch`). The first methods built lexicon-first ([`xrpc-surface.md`](./xrpc-surface.md)). New routes, so patch. |
| `0.10.8` | Tenancy stats ([`tenancy-stats.md`](./tenancy-stats.md)): `dev.antiphony.tenant.getStats` and `GET /api/v1/stats`. New route, so patch. The remote-post XRPC methods (`registerPost` and five more) and the service DID document landed with it; neither is part of the OpenAPI contract. |
| `0.10.9` | The `DIDs` descriptions stop offering opensocial groups (a Vox Pop org, a Bardcast table) as examples: their DIDs can't pass the custody check. Documentation of unchanged behaviour, so patch. |
| `0.11.0` | Space URIs move to `at:space/…` (the 2026-11-24 Spaces alpha, [`spaces-beta-readiness.md`](./spaces-beta-readiness.md)): emitted in the new form and accepted only in it. Breaking, so minor. `@phonicfactory/antiphony-shared` 0.16.0. |

### Next: the enrichment pipeline

[`enrichment-pipeline-plan.md`](./archive/enrichment-pipeline-plan.md) pre-registers the
version impact of each step, so the classification is decided before the code
is written rather than argued at PR time. The summary, applying the rules above:

- Nearly every step is **additive** — new optional stage keys, one new optional
  request flag — so **patch**, and none of it forces `/v2`.
- **One minor bump.** Making the post view resolve `durationMs`/`waveform` to
  the *processed* audio variant adds and removes no field, but changes what an
  existing field **means** — a consumer reads a different number for the same
  post. Under the pre-1.0 rules that is breaking: `0.3.x` → **`0.4.0`**. It is
  the failure mode this section exists to catch, because a meaning-only change
  looks additive in a diff.
- **`@phonicfactory/antiphony-shared` → `0.5.0`**, on the *package* axis, for renaming the
  exported `denoisedBlobCid`. Independent of the contract bump above.

## Docs

- The docs API reference is generated from `openapi.json`, so `info.version`
  surfaces automatically in the rendered reference — no separate step.
- **A contract change is not "shipped to docs" until the docs redeploy.** The
  docs site (`apps/docs`) deploys separately via Cloudflare on push; the API and
  the docs can be briefly out of step. When a contract change merges, confirm the
  docs redeploy picked up the regenerated `openapi.json`
  (`docs.antiphony.dev/openapi.json` should match the repo's).
- **Changelog.** Record every contract-version bump in
  [`CHANGELOG.md`](../CHANGELOG.md) at the repo root, one entry per version:
  what changed, and whether it is breaking. This is the human-readable companion
  to the semver number. Mark breaking items **BREAKING** inline, as the existing
  entries do.

## Checklist for a contract change

1. Change the route/schema.
2. Bump `OPENAPI_INFO.version` per the rules above.
3. `npm run gen:openapi -w @antiphony/core-api`; commit the regenerated
   `openapi.json` + `openapi.surface.json`.
4. Add a `CHANGELOG.md` entry.
5. After merge, verify the docs redeploy serves the new `openapi.json`.
