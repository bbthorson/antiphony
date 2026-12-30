# Sign playback with the service DID, and let tenants read bytes with service auth

**Status:** done. Proposed and decided 2026-12-11. Built 2026-12-11: §§ 1–5 (v2 signing,
spaces readiness in `/health` and `putSpace`, rotation, the v1 transition, and `getAudio`), as
contract 0.12.2 with `@phonicfactory/antiphony-shared` 0.19.0 and `@phonicfactory/antiphony-client` 0.5.0. Vox Pop reads its
bytes through `getAudio` the same day. Step 4 closed the transition: v1 and
`ANTIPHONY_PLAYBACK_SECRET` were removed in contract 0.12.3, one TTL after v2 shipped.
Amends the signed-playback part of [`spaces.md`](./spaces.md) (Phase 2) and leaves its Phase 3
plan alone.

## Why

Vox Pop's first production reply into a space failed on 2026-12-11 with "Reply space
unavailable". `dev.antiphony.space.putSpace` answers 503 `SPACES_UNAVAILABLE` when the deployment
has no `ANTIPHONY_PLAYBACK_SECRET` (`apps/core-api/src/adapters/inbound/xrpc/index.ts`), and
hydration and `getPlaybackUrl` mint no URL for spaced audio without it.

The incident itself is a missing setting. The problem behind it is how that setting was built:

- **A second, optional secret silently decides whether spaces work.** `wrangler.jsonc` calls it
  optional, `wrangler secret list` shows only names, and `/health` says nothing about it.
- **The deployment already has an identity key.** `ANTIPHONY_SERVICE_SIGNING_KEY` is published as
  the `#atproto` key of `did:web:api.antiphony.dev` (`/.well-known/did.json`) and already signs
  webhooks. The playback secret duplicates its job with a weaker property: only Antiphony can
  verify an HMAC.
- **Servers pass a credential around.** Tenants that need spaced bytes (Vox Pop's downloads, mp3
  renditions, transcoding) fetch the browser's signed URL and carry `sig` through.

Setting the secret would close the incident and leave all three in place, so this does not do
that.

## How atproto handles this elsewhere

- **Calls between services** carry inter-service JWTs signed by the caller's `#atproto` key and
  bound to one method (`lxm`) and one audience (`aud`), verified by resolving the caller's DID
  document. No shared secrets. Antiphony already requires this on every `/xrpc/*` route
  ([`service-auth.md`](./service-auth.md)).
- **Bluesky's media is public**: content-addressed and served unsigned from the PDS
  (`com.atproto.sync.getBlob`) and its CDN. Takedowns go through moderation and CDN invalidation.
- **Bluesky's private data** (chat) never gets a URL; it is reachable only through authenticated,
  proxied XRPC.
- **Spaces** gate reads with space credentials plus HTTP message signatures (`@atproto/space`). A
  browser's `<audio src>` cannot attach those, which is why `spaces.md` keeps signed URLs for
  playback. This does not revisit that.
- **One key, several purposes.** An atproto account's `#atproto` key signs both repo commits and
  service-auth JWTs; the formats keep the two apart. Antiphony's key already signs webhook bodies
  the same way.

So: authenticate servers per request with DID-signed tokens, use a short-lived URL only where a
browser has to play bytes, and sign that URL with the service's own DID key.

## Design

### 1. Playback URLs are signed with the service DID key (v2)

- **Message:** `antiphony-playback-v2\n{objectPath}\n{exp}`, UTF-8.
- **Signature:** ES256 with the P-256 key behind `ANTIPHONY_SERVICE_SIGNING_KEY`, in atproto's
  form: compact 64-byte `r‖s`, **low-S**, base64url without padding (86 characters). It is made by
  the same `P256Keypair` that signs webhooks, so the two can't drift apart.
- **URL shape:** unchanged. `…/api/v1/audio?url={objectPath}&exp={exp}&sig={sig}`. There is no `v`
  parameter: the version is inside the signed message, and the proxy tells the schemes apart by
  signature length (32 bytes is v1 HMAC, 64 is v2 ES256). This matters because Vox Pop's
  `fetchAntiphonyAudio` keeps only `url`, `exp` and `sig` when it rebuilds a URL, so a required `v`
  would break it.
- **Verification** uses the configured public key, `ANTIPHONY_SERVICE_PUBLIC_KEY`, which is the key
  the DID document publishes, through WebCrypto (`importP256Multikey` from
  `@phonicfactory/antiphony-shared/utils`). The proxy is the issuer, so it reads its own configuration rather
  than resolving its own DID. Anyone else can verify a URL by resolving
  `did:web:api.antiphony.dev`, so the proxy could later move to its own Worker with no secret to
  share. High-S signatures are rejected, as atproto's verifier does.
- **Domain separation:** the message starts with a fixed ASCII tag and a newline, so it can never
  be a webhook body (a JSON object) or a JWT signing input (`base64url.base64url`), the two other
  things this key signs.
- **Cost:** measured on Node 22, `P256Keypair.sign` takes about 0.3 ms, WebCrypto P-256 verify
  about 0.14 ms, and `@atproto/crypto`'s verify about 2 ms. So minting uses the keypair (once per
  spaced post per hydration) and the proxy, which runs on every range request, uses WebCrypto.
  Imported keys are cached per isolate. No cache of verified signatures: at this cost it would
  add state without a measured need.

### 2. Spaces depend on the service identity

- **Ready** means `serviceDidDocument()` returns a document: the DID is this host's `did:web`, both
  key settings are present, and the private key derives the published public key. A key the
  document does not publish cannot be verified by anyone else, so the private key alone is not
  enough.
- When not ready, `putSpace` answers 503 `SPACES_UNAVAILABLE` and names the reason, hydration
  omits the embed for spaced audio, and `getPlaybackUrl` answers 404, as before.
- **`/health`** gains `spaces: { status: "ready" }` or
  `spaces: { status: "unavailable", reason }`. The reason names the setting, never a value.
- **At startup**, `assertRequiredConfig()` refuses a key setting that is *malformed* (not 64 hex
  characters, not a `z…` Multikey). It does not refuse a *missing* key: no flag says a deployment
  hosts spaces, and refusing to start would take flat audio down with it. A missing or mismatched
  key is reported by `/health` and the 503 instead. A mismatch needs async key derivation, which
  `serviceDidDocument()` already does and logs.

### 3. Rotation

The DID document publishes one key. Rotating it would break every URL signed in the last hour, so
the proxy also accepts signatures by `ANTIPHONY_SERVICE_PREVIOUS_PUBLIC_KEY` when it is set. It is
verification-only and is not published in the DID document. To rotate:

1. Set `ANTIPHONY_SERVICE_PREVIOUS_PUBLIC_KEY` to the current public key.
2. Set the new `ANTIPHONY_SERVICE_SIGNING_KEY`, then the new `ANTIPHONY_SERVICE_PUBLIC_KEY`.
3. After an hour (`PLAYBACK_URL_TTL_SECONDS`), remove the previous key.

Webhook receivers cache the DID document for up to 300 seconds (`cache-control`), so they can
reject deliveries for that long after step 2. That is a property of webhooks and unchanged by
this.

### 4. The v1 transition

v1 URLs (HMAC-SHA256 keyed by `ANTIPHONY_PLAYBACK_SECRET`) are never minted again. The proxy kept
verifying them while that secret was set, so URLs already handed out kept playing until they
expired. *Done 2026-12-11 (contract 0.12.3):* one TTL later v1 and the setting were removed, and a
32-byte signature is now simply invalid. The secret is ignored if it is still set.

### 5. Tenants read their own bytes: `dev.antiphony.audio.getAudio`

A query (`cid`, optional `format: "mp3"`, `lexicons/dev/antiphony/audio/getAudio.json`) behind `requireServiceToken()`, tenancy-scoped by
`originAppId` like `getPlaybackUrl`, that streams the bytes with single-range support. It serves
flat and spaced audio alike, so a tenant has one read path. The tenant is the space's managing
app, so its signed request is the access decision, as it already is for `getPlaybackUrl`. It
shares the proxy's read path (`apps/core-api/src/adapters/inbound/audio-read-operation.ts`), so
renditions, ranges and on-demand transcodes behave the same and only the access decision differs.
Responses are `Cache-Control: private, no-store`.

Signed URLs then exist only at the last step: a tenant asks for one for a browser that is about to
play the audio. When Phase 3 lands, the protocol's credential-gated `getBlob` is how *other* apps
read spaced bytes. `getAudio` stays the tenant's path. It is not named `getBlob` because that name
already means "a repo's blob, public by CID" in `com.atproto.sync`, which is a different access
model.

## Order of work

1. `/health` reports spaces readiness, and readiness means the service identity.
2. v2 signing, verifying v1 while the secret is set.
3. `getAudio`, `@phonicfactory/antiphony-shared` minor bump, then tell tenants.
4. After one TTL in production: delete `ANTIPHONY_PLAYBACK_SECRET`; then remove v1 in code. (Done, 0.12.3.)

## Effect on tenants

- **URLs:** same shape, longer `sig`. Vox Pop's `PLAYBACK_SIG` accepts up to 128 characters, and
  `isSignedPlaybackUrl` keys on `exp` and `sig` only. Nothing changes in Vox Pop for step 2.
- **`@phonicfactory/antiphony-shared`:** adds the `getAudio` NSID and its query schema, a minor bump. Vox Pop
  pins it exactly, so it adopts `getAudio` with a deliberate bump.
- **Vox Pop:** swaps `fetchAntiphonyAudio`'s signed-URL fetch for `getAudio` in its own change, and
  stops parsing `sig` server-side.

## Open questions

1. Should the URL TTL drop from an hour? Server reads no longer depend on it, and shorter narrows
   the gap with credential revocation (`spaces.md` notes signed URLs can't match
   `notifyCredentialRevoked`). Against: a player seeking in long audio after expiry fails its next
   range request. Left at an hour until a client re-mints on 404.
2. Does the Phase 3 space signing key (the tenant's `#atproto_space` key, open question 1 in
   `spaces.md`) change anything here? It shouldn't: that key signs for the tenant, and this one
   signs for Antiphony.
