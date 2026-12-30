# Antiphony service-to-service auth

**Status:** implemented and enforced on every `/xrpc/*` route (`apps/core-api/src/middleware/auth.ts`, `apps/core-api/src/lib/atproto-service-auth.ts`). This is the contract a connecting application's backend (BFF) builds its Antiphony client against.

## Model

Antiphony is a headless service. Its authenticated callers are **applications** (a BFF, a worker), not end users. Every application authenticates with a short-lived **AT Protocol inter-service JWT** (`Authorization: Bearer <jwt>`) signed by the `#atproto` key published in its DID document (`did:web` or `did:plc`), and **asserts** which of its users is acting. Antiphony trusts that assertion within the app's own tenancy (`originAppId = iss`). End-user token verification stays in the calling app — Antiphony never sees a product's session machinery.

## The token

Standard [AT Protocol inter-service authentication](https://atproto.com/specs/xrpc#inter-service-authentication-temporary-specification):

| Claim / Header | Rule |
| :--- | :--- |
| `alg` | `ES256` (P-256) or `ES256K` (secp256k1). All other algorithms are refused. Signatures must use canonical low-S (`@phonicfactory/antiphony-client` normalizes WebCrypto ES256 signatures automatically). |
| `typ` | OAuth/DPoP token types (`at+jwt`, `refresh+jwt`, `dpop+jwt`) are refused to prevent token-type confusion. |
| `iss` | The calling application's AT Protocol DID (`did:web:...` or `did:plc:...`). Becomes `originAppId` for registered tenants. |
| `aud` | This Antiphony deployment's own service DID (`serviceDid()`, defaulting to `did:web:<host of ANTIPHONY_PUBLIC_BASE_URL>`). |
| `lxm` | The exact XRPC method NSID being called (e.g. `dev.antiphony.audio.createPost`). |
| `iat` / `exp` | Short-lived; max lifetime **600 seconds** (10 minutes), **30 seconds** clock skew tolerated. `@phonicfactory/antiphony-client` defaults to 60s. |
| `jti` | Unique replay identifier. `@phonicfactory/antiphony-client` `0.6.3`+ emits 16 random bytes (base64url) by default (`jti: false`/`null` omits it). Tokens carrying `jti` are single-use via `PostgresReplayGuard` (`seen_tokens`); tokens without `jti` remain accepted while callers upgrade (`requireJti` is `false`). |

`apps/core-api/src/lib/atproto-service-auth.ts` delegates verification to `@phonicfactory/atproto-cf-auth/service-auth`:

1. Structure, `alg` (`ES256` / `ES256K`), and `typ` check (rejecting `at+jwt`, `refresh+jwt`, and `dpop+jwt`).
2. Claims shape (`iss` is a valid `did:plc:` or `did:web:`, `aud`, `exp`, optional `iat`/`lxm`/`jti`).
3. Issuer allowlist check (`isAllowedIssuer`) before any cache read or outbound fetch.
4. Resolve `iss`'s DID document (`did:web` or `did:plc`, HTTPS-only, no redirects, 5s timeout, 256 KiB cap) and extract the verification method matching the JWT's `kid` (default `#atproto`). Cached in a bounded isolate LRU + `PIN_CACHE` KV (`didkey:<did>`, 1h fresh, 24h stale tolerance on transient resolution outages, 10s negative cache).
5. **Verify cryptographic signature** (strict low-S, curve matching `alg`) before trusting any claims. If the `kid` is missing from cache or verification fails against a cached key, perform at most one fresh DID resolution per 60 seconds and retry once for zero-downtime key rotation.
6. Check `aud`, `lxm`, `exp`, `iat`, and max lifetime.
7. Claim `${iss} ${jti}` atomically in `PostgresReplayGuard` (`seen_tokens`, `migrations/0016_seen_tokens.sql`, swept hourly by `antiphony_sweep_expired()`) after signature and temporal validation, so invalid or expired tokens cannot poison the replay table.

Use [`@phonicfactory/antiphony-client/service-auth`](../packages/client/service-auth.ts) (`createServiceAuthSigner` + `importPrivateKeyPkcs8` / `importPrivateKeyJwk`) to mint canonical low-S tokens with default random `jti` using standard WebCrypto (`crypto.subtle`) with zero dependencies.

## Request headers

| Header | Required | Meaning |
| :--- | :--- | :--- |
| `Authorization: Bearer <jwt>` | yes (except public reads & audio proxy) | Short-lived ES256/ES256K ATProto inter-service JWT signed by the app's `#atproto` key. |
| `X-Antiphony-Acting-Actor: <actorId>` | on `requireAuth` routes (writes, viewer-scoped lists, upload) | The app's stable id for the end user performing the action. Becomes `authorId` on created posts and the viewer for reply gating / `viewer` state. |
| `X-Antiphony-Acting-Actor-Did: <did>` | no | The actor's AT Protocol DID, if the app has verified one. Stamped as `authorDid` on created posts and required when `spaceAuthor: "actor"`. |

## Middleware tiers (`apps/core-api/src/middleware/auth.ts`)

1. **`requireAllowedDid()`** — Verifies the JWT and checks `iss` is in `ANTIPHONY_ALLOWED_APP_DIDS`. Used by `POST /xrpc/dev.antiphony.tenant.register` so an allowlisted application can register itself before calling data routes.
2. **`requireServiceToken()`** — Verifies the JWT, checks `iss` is in `ANTIPHONY_ALLOWED_APP_DIDS` **and** registered in the `tenants` table (cached 60s per isolate). Attaches `originAppId = iss` and optional `viewerUid` from `X-Antiphony-Acting-Actor`. Used for tenant-level operations (deletes, spaces, remote posts, DIDs, stats, playback URLs).
3. **`requireAuth()`** — Same as `requireServiceToken()`, plus requires `X-Antiphony-Acting-Actor` (`401` if absent). Used for user-scoped writes and reads (`createPost`, `reprocessPost`, `uploadAudio`, `listPosts`).
4. **`optionalTenantOrServiceAuth(lxm)`** — Three-tier auth on `dev.antiphony.audio.getPost` and `dev.antiphony.audio.getThread`:
   - **No `Authorization` header** → anonymous public caller (`originAppId = null`); serves flat (non-space) posts only.
   - **Registered tenant JWT** (`iss` allowlisted & registered) → full tenant context (`originAppId = iss`); can read tenant spaces.
   - **External ATProto inter-service JWT** → verified against `iss`'s `#atproto` key, `aud`, and `lxm`; sets `serviceAuthIss = iss` and serves flat posts only.
   - Any malformed or invalid `Authorization` header always returns `401` — never silently downgrades to anonymous.

## Error semantics

| Condition | Status | XRPC `error` |
| :--- | :--- | :--- |
| Missing `Authorization` header on a protected route | `401` | `AuthenticationRequired` |
| Invalid/expired/bad-signature/wrong-`lxm` JWT | `401` | `AuthenticationRequired` |
| Missing `X-Antiphony-Acting-Actor` on a `requireAuth` route | `401` | `AuthenticationRequired` |
| Valid JWT, but `iss` is not in `ANTIPHONY_ALLOWED_APP_DIDS` | `403` | `Forbidden` |
| Valid allowlisted JWT, but tenant has not called `dev.antiphony.tenant.register` | `403` | `Forbidden` |

## Configuration

- **`ANTIPHONY_ALLOWED_APP_DIDS`** — Comma-separated list of application DIDs permitted to register and call this deployment (e.g. `did:web:did.voxpop.audio,did:web:did.bardcast.app`).
- **`ANTIPHONY_PUBLIC_BASE_URL`** / **`ANTIPHONY_SERVICE_DID`** — Determines the expected JWT `aud` (`did:web:<host>` by default).
- **`SYSTEM_AUTH_TOKEN`** — Separate ≥32-char shared bearer secret for the internal `POST /api/v1/system/process-audio` re-drive route (`middleware/system-auth.ts`, fail-closed `503` if unset or too short). Never shared with applications.
