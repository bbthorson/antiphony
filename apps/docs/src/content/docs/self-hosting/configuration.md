---
title: Configuration
description: Environment variables and deploy targets for Antiphony's core.
---

`apps/core-api` runs on Cloudflare Workers and is configured through **bindings** and **environment values**. This page covers the full set and the deploy targets.

The distinction matters more than it looks:

- **Bindings** — the database, the R2 bucket, the queue, the KV namespace, the rate-limit Durable Object — are declared in [`apps/core-api/wrangler.jsonc`](https://github.com/phonicfactory/antiphony/blob/master/apps/core-api/wrangler.jsonc) and authorised *by being bound*. There is no R2 key or service-account credential anywhere in that file, and a binding a deployment doesn't attach is a missing capability rather than a broken credential.
- **Values** are either non-secret `vars` in the same file, or **Worker secrets** set out of band with `wrangler secret put`. Everything below marked "store as a secret" is the second kind. Locally, both live in `apps/core-api/.dev.vars` (gitignored) — see the [quick start](/self-hosting/quick-start/#4-configure-and-start-core-api).

Workers is the only supported host: there is no Node entry point. The values are plain strings, though, so nothing here is Workers-only syntax.

## Core variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string for records, transcripts, processing state, and idempotency keys. **Required** — the composition root throws rather than falling back. The SQL client runs `@neondatabase/serverless` over HTTP, so this must be a host that serves Neon's HTTP SQL endpoint; Neon's pooled (`-pooler`) host is the right one, since the driver is stateless per query. Store as a secret. |
| `ANTIPHONY_PUBLIC_BASE_URL` | **Required.** The absolute base URL this deployment answers on, e.g. `https://api.antiphony.dev`. The audio proxy streams bytes rather than redirecting, so `AudioEmbedView.url` is an absolute URL pointing back here — without this, a post with audio hydrates with no embed at all. Validated at startup. |
| `ANTIPHONY_PLAYBACK_SECRET` | Removed; no longer read. Playback URLs for audio in a [space](/api/overview/#private-audio-in-a-space) are signed with `ANTIPHONY_SERVICE_SIGNING_KEY`. If a deployment still has this secret, delete it. |
| `ANTIPHONY_SERVICE_SIGNING_KEY` | Optional. A P-256 private key (64 hex characters) that is this deployment's identity: it publishes the DID document at `/.well-known/did.json`, signs webhooks, and signs the playback URLs for audio in a [space](/api/overview/#private-audio-in-a-space). **Spaces need it:** without a published DID document, creating a space is a `503` and spaced audio gets no URL, and `GET /health` reports `spaces.status: "unavailable"` with the reason. A value that is not 64 hex characters stops the deployment at startup. Generate it with `npm run generate:service-key -w @antiphony/core-api`, which prints this value and the matching `ANTIPHONY_SERVICE_PUBLIC_KEY` and writes nothing to disk. Store as a secret, and set it **before** the public key. |
| `ANTIPHONY_SERVICE_PUBLIC_KEY` | Optional. The matching public key as a multibase Multikey (`z…`), a plain `var`. The document is served only when this equals the key derived from `ANTIPHONY_SERVICE_SIGNING_KEY` and `ANTIPHONY_SERVICE_DID` (default `did:web:` plus the host of `ANTIPHONY_PUBLIC_BASE_URL`) is this host's `did:web`; otherwise `/.well-known/did.json` is a `404`. A mismatch is logged as an error. |
| `ANTIPHONY_SERVICE_PREVIOUS_PUBLIC_KEY` | Optional, and only while rotating the service key. The public key (`z…`) being replaced, a plain `var`. The audio proxy accepts playback URLs signed by it as well as by the current key, so URLs minted before the rotation keep playing. It is not published in the DID document. To rotate: set this to the current public key, set the new `ANTIPHONY_SERVICE_SIGNING_KEY`, then the new `ANTIPHONY_SERVICE_PUBLIC_KEY`, and remove this an hour later. |
| `ANTIPHONY_PDS_HOST` | **Required.** The host an app DID's custody service endpoint (`#atproto_pds` or `#atproto_space_host`) must point to (e.g. `api.antiphony.dev`). Validated at startup. The DID registry (`dev.antiphony.tenant.registerDid`) and writes under a registered DID depend on it, and on migrations `0004` and `0005`. |
| `ANTIPHONY_R2_BUCKET` | Name of the bucket behind the `BLOBS` binding. Used for logging and for the rendition service's own addressing, not for authorisation. |
| `TRUSTED_PROXY_HOPS` | Number of proxy hops to trust when deriving the client IP from `X-Forwarded-For`. Used for aggregate IP limits when running behind a proxy. |
| `CLIENT_IP_SOURCE` | Source for resolving the client IP: `'cf'` (reads `CF-Connecting-IP` on Workers) or `'forwarded'` (reads `X-Forwarded-For`). Defaults to `'forwarded'` if unset. |
| `LOG_LEVEL` | One of `debug`, `info`, `warn`, `error`, `silent`. Defaults to `info` in production, `debug` otherwise. |
| `NODE_ENV` | Standard environment flag (`production` in deploys). |
| `SERVICE_NAME` | Optional. The service name in error reports (`serviceContext.service`). Set it per deployment, e.g. `antiphony-core-api`; unset, reports say `unknown`. On Cloud Run, `K_SERVICE` is used instead. |

:::note[There is no `ANTIPHONY_BACKEND` flag]
Which store backs the ports is decided by **which bindings are present**, not by a variable naming one. A deployment therefore cannot ask for Postgres and forget to attach the database. `GET /health` reports the answer as `backend`, alongside `records` and `blobs` presence signals (cached for 60s to prevent probing hot-loops), `spaces` (`{ status: "ready" }`, or `{ status: "unavailable", reason }` naming the missing or mismatched service-key setting), and the active `toggles` state (`stubProcessing`, `inlineProcessing`).
:::

:::note[Removed: `ANTIPHONY_ORIGIN_APP_ID`]
Tenancy now comes exclusively from the caller's service credential. The deployment-level default was removed because inferring a tenant from an env var let an untrusted request read an arbitrary tenant's data. Setting it today has no effect.
:::

## Tenant identity & service-to-service auth

Applications (BFFs, workers) are the callers of the `/xrpc/*` surface. Each application authenticates with a short-lived **AT Protocol inter-service JWT** (`ES256` or `ES256K`) signed by the `#atproto` key published in its DID document (`did:web` or `did:plc`), and asserts the acting end user via `X-Antiphony-Acting-Actor` (+ optional `X-Antiphony-Acting-Actor-Did`). Its verified `iss` DID is its tenancy key (`originAppId`) — there are no shared app API tokens to provision or rotate.

Full contract: [`specs/service-auth.md`](https://github.com/phonicfactory/antiphony/blob/master/specs/service-auth.md) and [`specs/tenant-onboarding.md`](https://github.com/phonicfactory/antiphony/blob/master/specs/tenant-onboarding.md).

| Variable | Purpose |
|---|---|
| `ANTIPHONY_ALLOWED_APP_DIDS` | Comma-separated list of application DIDs permitted to register and call this deployment, e.g. `did:web:did.voxpop.audio,did:web:did.bardcast.app`. An allowlisted app must call `POST /xrpc/dev.antiphony.tenant.register` once before calling data methods. |
| `ANTIPHONY_SERVICE_DID` | Optional. Overrides the expected JWT `aud` (defaults to `did:web:<host of ANTIPHONY_PUBLIC_BASE_URL>`). |
| `SYSTEM_AUTH_TOKEN` | Shared secret (≥32 chars) for internal `/api/v1/system/*` routes. The system-auth middleware expects `Authorization: Bearer <SYSTEM_AUTH_TOKEN>` and **fails closed** (503) if unset or too short. Store as a secret. |
| `RENDITION_SERVICE_TOKEN` | Optional dedicated bearer secret for outbound requests to `ANTIPHONY_RENDITION_SERVICE_URL`. Falls back to `SYSTEM_AUTH_TOKEN` if unset. Store as a secret. |

Resolved `#atproto` public keys are cached in isolate memory and the `PIN_CACHE` KV namespace (1 hour fresh, 24 hours stale tolerance on transient resolution outages).

## Audio enrichment

Opt-in processing runs five stages over a post's audio: **transcribe** (Whisper on Cloudflare Workers AI, or ElevenLabs Scribe), **denoise** (ElevenLabs Voice Isolator, or RNNoise in the rendition service), **trim** and **waveform** (ffmpeg, in the rendition service), and **assess** (Clef decision models on Cloudflare Workers AI, reading the transcript in Phase 1). None run unless the relevant variables below are set; a deployment with none of them still serves audio, it just does no enrichment. Stages requested against a deployment that can't run them settle `skipped`, not `pending`.

### Providers

| Variable | Purpose |
|---|---|
| `AI` binding | On a Cloudflare Worker, an `"ai": { "binding": "AI" }` block in `wrangler.jsonc` enables the `workers-ai` transcriber (Whisper, `@cf/openai/whisper-large-v3-turbo`) and assessor (Clef-flash, `@cf/cloudflare/clef-flash`). It needs no key: the binding is the credential. When bound it is **preferred over ElevenLabs** for transcription; denoise has no Workers AI equivalent. Not available under the Node entry. |
| `WORKERS_AI_STT_MODEL` | Optional. Overrides the Whisper model id. |
| `WORKERS_AI_ASSESS_MODEL` | Optional. Overrides the Clef model id used by `assess` (default `@cf/cloudflare/clef-flash`). |
| `ELEVENLABS_API_KEY` | Enables the ElevenLabs providers — Scribe (transcription) and Voice Isolator (denoise). **Presence alone selects them**; there is no separate enable flag. Absent → `transcribe` falls to Workers AI if bound and `denoise` to RNNoise if a transcode backend is configured; otherwise each settles `skipped`. Store as a secret. |
| `ELEVENLABS_STT_MODEL` | Optional. Overrides the default Scribe model id used for transcription. Not validated against a list of known ids — a typo reaches the provider and fails the stage — so the resolved value is logged on first use. |
| `AUDIO_RENDITION` binding | On a Cloudflare Worker, the `containers` block and `AUDIO_RENDITION` Durable Object binding in `wrangler.jsonc` run the transcode backend ([`apps/audio-rendition`](https://github.com/phonicfactory/antiphony/tree/master/apps/audio-rendition)) as a Cloudflare Container deployed with the Worker. `wrangler deploy` builds its image, so it needs Docker. It is used once `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `SYSTEM_AUTH_TOKEN` are set; until then `ANTIPHONY_RENDITION_SERVICE_URL` (below) is used. `/health` reports which in `rendition.backend`. |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | R2 S3 API credentials the container uses to write mp3 renditions. Passed into the container at start; the Worker itself still uses its `BLOBS` binding. Store the keys as secrets. |
| `ANTIPHONY_RENDITION_SERVICE_URL` | Base URL of the transcode backend when it runs somewhere other than the container binding (any host that runs the image). Enables `trim`, `waveform` and the `rnnoise` denoiser, and lets `GET /api/v1/audio?format=mp3` build a rendition on a miss instead of 404ing. Absent (with no container binding) is a **supported state**: these stages resolve unavailable and settle `skipped`, and the audio proxy serves only renditions that already exist. Requires `SYSTEM_AUTH_TOKEN` — the service is system-authed, so a URL without a token is the same failure wearing a 401. |

:::caution[A placeholder is not the same as absent]
The value is only checked for being non-empty. A URL like `https://…-REPLACE_ME.run.app` therefore counts as *configured*: every miss fetches a host that does not resolve, waits, logs `service unreachable`, and 404s anyway. This shipped to production for a day. If the URL needs to change, change it to a real one or **remove it** — never to a marker.
:::

#### Choosing providers and models: the processing profile

Optional, and rarely needed for a single-tenant deployment: with no profile, each stage tries every provider it can run, in this order, which is the behavior described above.

| Stage | Providers, in default order |
|---|---|
| `transcribe` | `workers-ai`, `elevenlabs` (and `stub`, only when named) |
| `denoise` | `elevenlabs`, `rnnoise` (and `stub`). The RNNoise model is a file in the service image; set `ANTIPHONY_RNNOISE_MODEL` on the service to point at another `.rnnn` model |
| `trim` | `service` (and `stub`) |
| `waveform` | `service` (and `stub`) |
| `assess` | `workers-ai` (and `stub`) |

**A stage moves to the next provider only when a clip doesn't fit one.** Each provider declares the input it accepts; ElevenLabs Voice Isolator, for one, refuses clips under 4.6 seconds or over 5 minutes, so on a deployment with both denoisers a short clip is denoised by RNNoise. Moving on happens only for input the provider can't take, never because a call failed: an outage or a bad key still fails the stage. When no provider fits, the stage settles `skipped`.

To choose differently, set **`ANTIPHONY_PROCESSING_PROFILES`** to a JSON object with a `default` for every tenant and overrides per tenant, keyed by the tenant's DID (its `originAppId`):

```json
{
  "default": {
    "transcribe": { "providers": ["elevenlabs"] },
    "denoise": { "providers": ["rnnoise"] }
  },
  "tenants": {
    "did:web:did.example.com": {
      "transcribe": {
        "providers": ["workers-ai"],
        "model": "@cf/openai/whisper-large-v3-turbo",
        "params": { "vocabulary": ["The Vergecast", "Decoder"] }
      },
      "assess": { "params": { "sets": ["quality", "relevance"] } }
    }
  }
}
```

| Field | Stages | Meaning |
|---|---|---|
| `providers` | all | Providers to try, in order. Replaces the default order; a tenant's list replaces the `default`'s, never adds to it |
| `model` | `transcribe`, `assess` | The model for the first listed provider that takes one. Other stages have no model to set, and the profile is refused if one is given |
| `params.sets` | `assess` | Named question sets (default `quality`; `relevance` always includes `quality` and applies its questions to replies only; `intent` asks whether something still needs doing and whether the speaker is addressing someone). An unknown name stops the deployment |
| `params.vocabulary` | `transcribe` | Words every post from this tenant may contain, such as show names: up to 50, each up to 64 characters. Sent to the transcriber after the app's per-post `transcribeHints` and the post's text. Whisper on Workers AI uses them; ElevenLabs ignores them for now. A tenant's list replaces the `default`'s |

A tenant's settings are laid over the `default`'s field by field: a tenant that sets only `model` keeps the default's providers.

- **Checked at startup.** A profile that isn't valid JSON, has an unknown stage or field, or keys a tenant by anything but a DID stops the deployment, with every problem listed. A typo would otherwise leave every tenant on defaults without a word.
- **An unknown or unconfigured provider is dropped from its list,** with an `error` log, and the rest of the list stands. A list with nothing left leaves the stage unavailable for that tenant only (its neighbours keep working); it never falls back to the `default`'s list, which would silently overrule the tenant's.
- **`stub` is only ever reachable by naming it.** A deployment that loses its API key reports the stage as unavailable and settles requests `skipped`; it never degrades into saving stub transcripts as real records. For stubs across the board, use `ANTIPHONY_PROCESSING_STUB` (below), which overrides the profile.
- **This is ops config, not a tenant-facing feature.** A tenant cannot name its own provider or model over the API, so it can never invoke an arbitrary expensive model on your key. Changing the profile is a deploy, not a request.
- **A tenant can ask for a class, which only narrows its list.** Every provider is `standard` (RNNoise, Whisper on Workers AI, the transcode `service`) or `premium` (the ElevenLabs providers). A request's `processing.classes` (for example `{ "denoise": "standard" }`) runs only the standard providers in the tenant's list, or tries its premium ones first; it can never add a provider you didn't list. So **listing a premium provider for a tenant is what lets it ask for premium**. A class the tenant's list can't serve is refused with a 400 (`PROCESSING_CLASS_UNAVAILABLE`), and `describeServer` lists the classes your `default` serves per stage.
- **Capabilities are per tenant.** `processing` opt-ins settle `skipped` for a tenant whose providers can't run, while the same request succeeds for a tenant on working ones.

The profile is stored in an environment variable for now; it is planned to move into the database's `tenants` table.

#### Deprecated: per-stage and per-tenant provider variables

These are replaced by the processing profile and will be removed in a later release. While the profile is unset they are still read, translated into a profile, with a warning naming each one. **Setting the profile and any of these together stops the deployment.**

| Variable | Profile equivalent |
|---|---|
| `ANTIPHONY_TRANSCRIBER`, `ANTIPHONY_DENOISER`, `ANTIPHONY_TRIMMER`, `ANTIPHONY_WAVEFORM`, `ANTIPHONY_ASSESSOR` | `default.<stage>.providers`, a list of one |
| `ANTIPHONY_APP_TRANSCRIBERS`, `ANTIPHONY_APP_DENOISERS`, `ANTIPHONY_APP_TRIMMERS`, `ANTIPHONY_APP_WAVEFORMS`, `ANTIPHONY_APP_ASSESSORS` | `tenants[did].<stage>.providers` |
| `ANTIPHONY_APP_STT_MODELS`, `ANTIPHONY_APP_ASSESS_MODELS` | `tenants[did].transcribe.model`, `tenants[did].assess.model` |
| `ANTIPHONY_APP_ASSESS_SETS` | `tenants[did].assess.params.sets` |

The per-tenant variables are comma-separated pairs. **Write each as `did=value`**: tenants are identified by DID, and a DID contains colons, so an entry written `did:web:example.com:rnnoise` is split at its first colon and matches no tenant. Entries whose key is not a DID (an old slug such as `voxpop`) are dropped with a warning.

### Dispatch

Processing runs out of band, never inside the create/patch request.

**On Workers this is a binding, not a variable.** `PROCESSING_QUEUE` in `wrangler.jsonc` names a Cloudflare Queue whose consumer is the same Worker's `queue()` handler — so there is no worker URL to configure and no token stored per task. Batch size is deliberately **1**: one message is one full processing pass (a denoise call over a multi-megabyte upload, then transcription), the whole batch shares one 15-minute invocation, and blowing that budget retries every message in the batch including the ones that already succeeded. Concurrency belongs between invocations, where Cloudflare scales consumers on its own. Three attempts, then the dead-letter queue.

The queue is the only durable dispatcher. Without the binding, processing runs inline only when `ANTIPHONY_PROCESSING_INLINE` is set (below); otherwise dispatch is a no-op. The Cloud Tasks adapter that served Node hosts was removed with the Cloud Run deployment.

### Stage-settled webhooks

Optional. When a tenant configures a `webhookUrl` via `POST /xrpc/dev.antiphony.tenant.register` (must be `https://`, or loopback `http://` for local dev), the core POSTs a signed webhook to that URL each time an enrichment stage reaches a terminal state (`ready` / `failed` / `skipped`), a post is deleted, or a remote post changes/disappears.

Webhooks are **DID-signed** with this deployment's `ANTIPHONY_SERVICE_SIGNING_KEY` (`ES256`, verified against `/.well-known/did.json` via `verifyWebhookSignature` from `@phonicfactory/antiphony-shared`) — there are no per-tenant shared webhook secrets to configure. Deliveries also carry `X-Antiphony-Timestamp` and `X-Antiphony-Event-Id`. Delivery is best-effort (up to 3 attempts, 3s timeout, no redirects) and is a latency accelerator over the authoritative post state.

### Development flags

:::danger[Prohibited in production]
Both flags below are for **local and test environments only**. In a production deployment (`NODE_ENV=production`), setting either `ANTIPHONY_PROCESSING_INLINE` or `ANTIPHONY_PROCESSING_STUB` causes startup validation to fail and the service refuses to start.
:::

| Variable | Purpose |
|---|---|
| `ANTIPHONY_PROCESSING_INLINE` | When `true`, runs processing **synchronously inside the request** — the local/test trigger, no queue needed. Wins over every durable dispatcher in development/test, so a developer with queue config in their shell can't enqueue against a real queue by accident. |
| `ANTIPHONY_PROCESSING_STUB` | When `true`, wires pass-through **stub providers** instead of ElevenLabs — exercises the full create → process → hydrate loop with no key and no billing. Wins over `ELEVENLABS_API_KEY`, so a real key in the shell can't accidentally bill from a test run. |

With no queue binding and no `ANTIPHONY_PROCESSING_INLINE`, dispatch is a no-op (logged and dropped) — enrichment is effectively off. Note the two flags govern different axes and neither implies the other: `_STUB` decides which providers can do the work, `_INLINE` decides who runs it.

## Deployment

The hosted reference deploy at `api.antiphony.dev` runs on **Cloudflare Workers** against **Neon** and **R2**, configured by [`apps/core-api/wrangler.jsonc`](https://github.com/phonicfactory/antiphony/blob/master/apps/core-api/wrangler.jsonc) and shipped by [`.github/workflows/deploy.yml`](https://github.com/phonicfactory/antiphony/blob/master/.github/workflows/deploy.yml). See [`deploy/README.md`](https://github.com/phonicfactory/antiphony/blob/master/deploy/README.md) for the one-time setup: the KV namespace and queues to create, the four Worker secrets, and the schema to apply.

The service layer is portable by construction — `packages/core` has zero backend imports and every backend touch goes through a port — so the reference deploy's choice of runtime is not a constraint on yours. What each target has to supply is a Postgres and a blob store behind the existing ports:

- **Cloudflare Workers** — Neon behind `DATABASE_URL`, plus an R2 bucket, a queue, a KV namespace and a Durable Object namespace. What the reference deploy runs.
- **A container or VM** — any Postgres and any object store. You implement the `BlobStore` port against it; the Postgres bindings are already in the tree.

The one hard requirement either way is a reachable Postgres. There is no CORS allowlist to configure: core-api runs no CORS middleware, because every authenticated caller is a backend signing ATProto service-auth JWTs and the one browser-facing surface — the anonymous audio proxy — is an `<audio src=…>` no-cors load governed by `Cross-Origin-Resource-Policy`.

:::note[Why not Hyperdrive, and why not D1]
Two questions the reference deploy gets asked, both decided rather than defaulted.

**No Hyperdrive.** The SQL client runs `@neondatabase/serverless` in HTTP mode, which derives an HTTPS endpoint from the connection string's *hostname*. A Hyperdrive string points into Cloudflare's network, which serves no such endpoint — so binding Hyperdrive with this driver doesn't degrade the database, it breaks it outright. Adopting it means replacing the driver with one that speaks the wire protocol, behind the unchanged one-method `SqlClient` port. [Smart Placement](https://developers.cloudflare.com/workers/configuration/smart-placement/) addresses the same geography problem from the other end and is on.

**Not D1, for the domain data.** The deciding argument is portability, not capability. The whole point of the ports is that a self-hoster can run this on their own stack; making the canonical store a Cloudflare-only one would invert the property they exist to protect. Postgres is the portable choice. Where Cloudflare-native storage *is* the better answer, it's used: rate-limit buckets are a Durable Object, and renditions are stored as nothing at all — the path is derivable and existence is an R2 `HEAD`.
:::

## Where next?

- [Quick start](/self-hosting/quick-start/) — get it running locally first.
- [Build your own app](/build-your-own/overview/) — point a client at your deployment.
- [API reference](/api/overview/) — the surface your deployment exposes.
