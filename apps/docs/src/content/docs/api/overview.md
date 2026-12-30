---
title: API reference
description: The /xrpc/* endpoints and audio playback proxy exposed by Antiphony's core.
---

The canonical contract is the **[lexicons](/lexicons/overview/)** — the `dev.antiphony.*` records, queries, and procedures every endpoint speaks. Browse every method's exact parameters, input/output shapes, and declared errors in the **[Lexicon reference](/lexicons/reference/)**, generated directly from `lexicons/dev/antiphony/**/*.json`.

Use **[`@phonicfactory/antiphony-client`](https://github.com/phonicfactory/antiphony/tree/master/packages/client)** for a zero-dependency typed XRPC client with built-in WebCrypto ES256 service-auth signing.

This page covers the high-level shape of the surface, authentication, spaces, remote posts, and limits.

## What's covered

Every endpoint lives in **`apps/core-api`** — the open-core service. Apps built on the core add their own product-specific endpoints on top; those aren't part of this open core.

The canonical XRPC families under `/xrpc/*`:

- **Hosted audio (`dev.antiphony.audio.*`)** — `uploadAudio`, `createPost`, `getPost`, `getPosts`, `getThread`, `listPosts`, `reprocessPost`, `getPlaybackUrl`, `getAudio`, `deletePost`, and `eraseAuthor`. One record type (`dev.antiphony.audio.post`); `reply` presence is prompt-vs-reply.
- **Remote posts (`dev.antiphony.audio.*`)** — `registerPost`, `getRemotePost`, `getRemotePosts`, `listRemotePosts`, `getRemoteThread`, `reprocessRemotePost`, `unregisterPost`, and `recheckRemoteSpace`, for posts whose records live in another repo.
- **Spaces (`dev.antiphony.space.*`)** — `putSpace`, `getSpace`, and `deleteSpace`, for permissioned places whose audio plays only from signed, expiring URLs.
- **Tenancy & DIDs (`dev.antiphony.tenant.*`)** — `register`, `getRegistration`, `getStats`, `getProcessingHealth`, `redriveProcessing`, and multi-DID registration (`registerDid`, `getDid`, `listDids`, `unregisterDid`).
- **Server metadata (`dev.antiphony.server.describeServer`)** — Public deployment identity and service DID.

And one plain HTTP media route:

- **Audio playback proxy (`GET /api/v1/audio`)** — Streams stored audio bytes (with `Range` support and optional `?format=mp3` renditions): from a stable, non-expiring URL for public audio, and a signed URL expiring in an hour for audio in a space.

`GET /xrpc/dev.antiphony.audio.listPosts` has two slices: by default the **viewer's own** posts (optionally filtered by `kind`), and with `?rootAuthor=<id>` the replies whose thread root that id authored — "replies addressed to X", the raw feed you'd compose an inbox from. Both slices accept an optional `?excludeSpaceType=<nsid>` to omit posts stored in spaces of that type while keeping flat posts and other space types.

That's the whole public contract: Antiphony is a headless post store plus audio hygiene. There is no user/profile/handle surface — end-user identity and profile data belong to the calling application, and the acting actor's AT Protocol DID is asserted per request (`X-Antiphony-Acting-Actor-Did`), never registered.

Internal plumbing (`POST /api/v1/system/process-audio`) stays out of the public contract and is gated by a separate `SYSTEM_AUTH_TOKEN`.

## Reply gating

Replies are **not** an open comment thread — the AppView enforces who may reply, and clients should reflect that:

- **Replying to a prompt** is open to any authenticated viewer (the app's default audience policy).
- **Replying to a reply** is restricted to that branch's **two participants** — the prompt's author (the creator) and the responder who opened the branch. Anyone else gets a `403` (`Forbidden`).

A reply's `reply` StrongRefs must name the stored records: `parent` is the post being answered, with its current `cid`, and `root` is that thread's prompt, with its `cid`. Both are sealed into the reply's own CID, so a stale or placeholder CID is refused with `400` (`ReplyCidMismatch`). The rule is enforced on **write** (`createPost`) and surfaced on **read**: every `AudioPostView` carries a `viewer` block with `canReply` and `replyDisabledReason` (`unauthenticated` or `not_a_participant`). Drive your reply affordance off `viewer.canReply`.

## Authentication

Antiphony is called by **applications** (a BFF, a worker), not directly by end-user browsers. Every authenticated call presents a short-lived **AT Protocol inter-service JWT** (`ES256` or `ES256K`) signed by the `#atproto` key published in your app's DID document (`did:web` or `did:plc`), and asserts which of *its* users is acting:

```
Authorization: Bearer <atproto-service-auth-jwt>
X-Antiphony-Acting-Actor: <your-internal-user-id>
X-Antiphony-Acting-Actor-Did: <their-at-protocol-did>   # optional
```

JWT claims:
- `iss`: Your application's DID (`did:web:...` or `did:plc:...`) — this becomes your tenancy key (`originAppId`).
- `aud`: This deployment's service DID (e.g. `did:web:api.antiphony.dev`).
- `lxm`: The exact XRPC method NSID being called (e.g. `dev.antiphony.audio.createPost`).
- `iat` / `exp`: Short-lived (max `600s` lifetime, `30s` clock skew tolerated; `@phonicfactory/antiphony-client` defaults to `60s`).

**Onboarding & registration:** Your app's DID must be listed in the deployment's `ANTIPHONY_ALLOWED_APP_DIDS`, and your app must call `POST /xrpc/dev.antiphony.tenant.register` once before calling data methods (idempotent; also sets optional `displayName` and `webhookUrl`). Full contract: [`specs/service-auth.md`](https://github.com/phonicfactory/antiphony/blob/master/specs/service-auth.md) and [`specs/tenant-onboarding.md`](https://github.com/phonicfactory/antiphony/blob/master/specs/tenant-onboarding.md).

**Auth tiers:**
- **User-scoped routes** (`createPost`, `reprocessPost`, `uploadAudio`, `listPosts`) require a registered tenant JWT **and** `X-Antiphony-Acting-Actor`.
- **Tenant-level routes** (deletes, spaces, remote posts, DIDs, stats, playback URLs) require a registered tenant JWT; `X-Antiphony-Acting-Actor` is optional.
- **Public-capable reads** (`getPost`, `getThread`) accept anonymous calls, registered tenant JWTs (which can also read tenant spaces), or external ATProto inter-service JWTs (flat non-space posts only). A malformed or invalid `Authorization` header always returns `401`.
- **Audio playback proxy** (`GET /api/v1/audio`) is capability-based: allowlisted content-addressed `blobs/` paths resolved to audio bytes or derived renditions (`?format=mp3`). Audio in a space also requires a signature (`exp` + `sig`) in the URL.

:::note[Audio is public unless it's in a space]
Audio uploaded outside a space is content-addressed and public by CID, including blobs uploaded before being attached to a post. Anonymous callers can trigger on-demand transcodes of public audio through the audio proxy. Byte range requests adhere to RFC 7233: requesting an offset beyond the total file size returns `416 Range Not Satisfiable` with a `Content-Range: bytes */<totalSize>` header.
:::

## Private audio in a space

A **space** is an [atproto space](https://github.com/phonicfactory/antiphony/blob/master/specs/spaces.md): a permissioned place for records, named by a type (an NSID) and a key, with your app's DID as its authority (or a DID your app registered; see [DIDs your app acts for](#dids-your-app-acts-for)). Posts in a space have space URIs (`at:space/{authority}/{type}/{skey}/{authorSegment}/dev.antiphony.audio.post/{rkey}`), and their audio plays only from **signed URLs that expire after an hour**.

1. **Create the space** — `POST /xrpc/dev.antiphony.space.putSpace` with `{ type, skey, readPolicy?, writePolicy? }` (both policies default to `member-list`). Idempotent; replaces policies. A DID is a valid `skey`.
2. **Upload into it** — pass `spaceType` and `skey` query parameters on `POST /xrpc/dev.antiphony.audio.uploadAudio`. The response's `space` says where the blob lives. **The first upload of a given set of bytes decides this**, so re-uploading identical bytes can't make private audio public, or the reverse.
3. **Post into it** — `POST /xrpc/dev.antiphony.audio.createPost` with `space: { type, skey }`. The space must exist (`404`), the audio must live in the same space, and a flat post can't use audio that lives in one (`400` either way). A reply's placement is never less private than its parent's.
4. **Play it** — post views carry a signed `embed.audio.url`, and `GET /xrpc/dev.antiphony.audio.getPlaybackUrl` signs on request. Fetch a fresh one rather than storing it. Without a valid signature the proxy answers `404`. Responses are `Cache-Control: private` and never cached past the signature.
5. **Read it on your server** — `GET /xrpc/dev.antiphony.audio.getAudio?cid=…` (optional `format=mp3`, and a `Range` header) streams the bytes with your service auth, for audio in a space or not. Use it to download, transcode or forward audio. Signed URLs are for the browser that plays the audio, so don't fetch one server-side and pass its signature around.

The author segment of a space URI is chosen per post with `spaceAuthor`:
- `authority` (the default): your app's DID (or registered group DID).
- `actor`: the acting person's own DID, from `X-Antiphony-Acting-Actor-Did`.

Signed URLs are signed with the deployment's service key, the `#atproto` key in its DID document (`/.well-known/did.json`): ES256 over `antiphony-playback-v2\n{objectPath}\n{exp}`, low-S, base64url. Anyone can verify one against that document, but treat the URL as opaque. A deployment without a published DID document answers `503` (`SpacesUnavailable`) to `putSpace`, and its `GET /health` says why under `spaces`.

## DIDs your app acts for

Your app writes under its own DID (`iss`). To also act for another DID whose document names this Antiphony as its space host (`#atproto_space_host`), such as a group DID, register it with `POST /xrpc/dev.antiphony.tenant.registerDid` (`{ did, role: "group", subjectRef? }`):

- **Custody is proven first:** `400 DidCustodyDisproved` if the DID document doesn't name this Antiphony; `503 DidUnreachable` if it can't be read.
- **One tenant per DID:** `409 DidTaken` if owned by another tenant; `409 DidRegisteredDifferently` if re-registered with a different role/subject.
- Query with `GET /xrpc/dev.antiphony.tenant.getDid?did=…` and `GET /xrpc/dev.antiphony.tenant.listDids`; remove with `POST /xrpc/dev.antiphony.tenant.unregisterDid` (`409 DidInUse` if posts or spaces still reference it).

Once registered, pass `authority: "<did>"` on `createPost`, `putSpace`/`getSpace`/`deleteSpace`, and `spaceAuthority` on `uploadAudio`.

## Posts held in another repo

A **remote post** is a `dev.antiphony.audio.post` record that lives in a repo Antiphony doesn't host (a person's PDS or a group's repo). Your app writes the record there, then registers it here; Antiphony copies and processes its audio, plays it, and drops its copy once the record is gone.

- **Register:** `POST /xrpc/dev.antiphony.audio.registerPost` with `{ uri, cid, processing?, delegationToken?, record?, bytesFrom? }`.
- **Read & list:** `getRemotePost`, `getRemotePosts` (up to 25 URIs), `listRemotePosts`, and `getRemoteThread`. By default, `getRemoteThread` returns registered replies across every space (and flat replies) under `root`, so a thread can span spaces; pass `?space=at:space/{authority}/{type}/{skey}` to restrict replies to one space (important when private conversations point back to a shared question).
- **Hosted replies to remote prompts:** `dev.antiphony.audio.createPost` accepts a registered flat public remote prompt (`space === null`, `kind === 'prompt'`) as `reply.parent` (with `reply.root` matching `reply.parent`) and an optional tenant-asserted `rootAuthorId` (defaulting to the remote post's `repoDid`) so `listPosts?rootAuthor=` and branch reply gating work as for hosted prompts. Read those hosted replies with `dev.antiphony.audio.getThread?parentUri=<at-uri>` (tenant-authenticated only; returns `remoteParent` for a remote post or `parent` for a hosted post).
- **Reprocess:** `POST /xrpc/dev.antiphony.audio.reprocessRemotePost`.
- **Remove:** `POST /xrpc/dev.antiphony.audio.unregisterPost` (subsequent reads answer `410 RemotePostDeleted`).
- **Space rechecks:** `POST /xrpc/dev.antiphony.audio.recheckRemoteSpace` with `{ space, delegationToken }` in response to `remote.recheck_requested` webhooks.

Antiphony rechecks each public remote post hourly, sending `remote.gone` or `remote.changed` webhooks as needed.

## Counting your posts

`GET /xrpc/dev.antiphony.tenant.getStats` answers how many posts your app has (`posts` and `remotePosts`, split into `totals`, `windows.last24h`, and `windows.last7d`, plus `asOf`), requiring only a tenant JWT (no acting actor).

## Checking on audio processing

`GET /xrpc/dev.antiphony.tenant.getProcessingHealth` reports on your app's audio processing: per-stage status counts for posts created in the last 7 days (`stages`), posts stuck in `pending` (`stuck`), and posts with a failed stage, each with the reason it failed (`failed`). Posts are named by id, never by author. It needs only a tenant JWT.

`POST /xrpc/dev.antiphony.tenant.redriveProcessing` with `{ "id": "<postId>" }` puts one post's processing back on the queue. It requests no stage the post did not already request; pass `"retryFailed": true` to also re-run stages that failed, which spends again on billable stages.

## Response & error format

XRPC methods return the bare JSON payload directly (no wrapper envelope). On failure, every `/xrpc/*` endpoint returns the standard AT Protocol error shape:

```json
{
    "error": "RecordNotFound",
    "message": "Post not found: 3mrj6z52xwsj7"
}
```

The `X-Request-ID` response header is echoed on every request — propagate it from your client (`X-Request-ID: <uuid>`) for end-to-end tracing.

## Limits

- **JSON body size:** `createPost` and `reprocessPost` enforce a **256 KB** maximum (`413 PayloadTooLarge`).
- **Audio uploads (`dev.antiphony.audio.uploadAudio`):** Raw binary body with `Content-Type`, up to **25 MB**, accepting `audio/m4a`, `audio/x-m4a`, `audio/mp4`, `audio/mpeg`, `audio/webm`, `audio/ogg`, `audio/wav`.
- **Rate limits:** Keyed on the acting actor (`X-Antiphony-Acting-Actor`) or tenant (`originAppId`) alongside aggregate IP limiters. Exceeding a limit returns `429 RateLimitExceeded`:
  - Writes (`createPost`, `reprocessPost`): 10 / 15 min per actor (120 / 15 min aggregate IP)
  - Reads (`getPost`, `getThread`, `listPosts`, spaces, audio): 60 / min per actor/tenant (600 / min aggregate IP)
  - Tenant mutations (`putSpace`, `deletePost`, remote posts, DIDs): 20 / min (600 / min aggregate IP)
  - Uploads (`uploadAudio`): 20 / hour per actor (120 / 15 min aggregate IP)
- **Idempotency:** `createPost` and `uploadAudio` honour an `Idempotency-Key` header (scoped per tenant + actor). Failed requests release the claim immediately; an in-flight duplicate returns `409 Conflict`.

## Source of truth

Every method's schema lives in [`lexicons/dev/antiphony/`](https://github.com/phonicfactory/antiphony/tree/master/lexicons/dev/antiphony) and is validated in CI against `@atproto/lex-document` and against `@phonicfactory/antiphony-shared`'s Zod schemas. See the **[Lexicon reference](/lexicons/reference/)** for the full generated method list.
