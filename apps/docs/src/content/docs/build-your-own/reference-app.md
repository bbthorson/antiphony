---
title: "Example: the reference app"
description: A read of apps/reference — a real, buildable consumer of Antiphony that drives the full record → upload → post → render loop.
---

`apps/reference` (`@antiphony/reference`) is a small Vite + React SPA that drives the **entire** Antiphony loop against `apps/core-api` using `@phonicfactory/antiphony-client`, `@phonicfactory/antiphony-capture-kit`, and `@phonicfactory/antiphony-shared`. It is deliberately **unbranded** — the point is to prove the *protocol* is usable by a client that carries no product's design language.

The source is in [`apps/reference/`](https://github.com/phonicfactory/antiphony/tree/master/apps/reference); this page walks the parts that matter.

## The whole loop in three XRPC calls

```
record (mic) → POST /xrpc/dev.antiphony.audio.uploadAudio → build a dev.antiphony.embed.audio
             → POST /xrpc/dev.antiphony.audio.createPost  → create the audio.post
             → GET  /xrpc/dev.antiphony.audio.getPost     → render the hydrated view
```

## 1. Authenticate (from the server side, always)

Antiphony authenticates **applications** using short-lived ES256 AT Protocol inter-service JWTs signed by the app's `#atproto` key — whoever holds that private key can act as any user in that tenancy, so it can never ship in a browser bundle. The browser calls `/xrpc/*` on its own origin, and a small Vite middleware (`server/dev-bff.ts`) signs each request and attaches the acting-actor header server-side:

```
browser ──/xrpc/*──▶ dev BFF ──Authorization: Bearer <ES256 JWT>──▶ core-api
                               X-Antiphony-Acting-Actor: <your user id>
```

```ts
// apps/reference/server/dev-bff.ts (shape)
const jwt = await signer({ kind: 'xrpc', lxm });
headers.set('authorization', `Bearer ${jwt}`);
headers.set('x-antiphony-acting-actor', resolveActingActor(req));
```

In production you swap the Vite middleware for your own BFF, Worker, or edge function, deriving the acting actor from your own session. The browser client (`src/lib/api.ts`) carries **no key and no `Authorization` header**.

## 2. Upload, create, and hydrate

`src/lib/api.ts` wraps `@phonicfactory/antiphony-client` pointed at `baseUrl: ''` (same-origin):

```ts
// 1. Upload audio bytes → content-addressed blob ref
const audioBlob = await client.uploadAudio(recording.blob, filename);

// 2. Create dev.antiphony.audio.post → returns rkey
const postId = await client.createPost({
    text: 'What should we cover next week?',
    embed: { $type: 'dev.antiphony.embed.audio', audio: audioBlob },
});

// 3. Read back the hydrated AudioPostView (playback URL, transcript, viewer state)
const view = await client.getPost(postId);
```

## Configuration

Configuration lives on the **server** side of the BFF (no `VITE_` prefix, so Vite never inlines secrets into the browser bundle):

| Variable | Purpose |
|---|---|
| `ANTIPHONY_CORE_API_URL` | Where the BFF forwards — a local core-api (`http://localhost:8787`) or the live API (`https://api.antiphony.dev`). |
| `ANTIPHONY_APP_DID` | Your application's allowlisted, registered DID (`did:web:...` or `did:plc:...`). |
| `ANTIPHONY_APP_PRIVATE_KEY` | PKCS#8 PEM or base64-encoded P-256 private key matching the `#atproto` key in your DID document. |
| `ANTIPHONY_SERVICE_DID` | Optional. Target Antiphony service DID (defaults to `did:web:<host of ANTIPHONY_CORE_API_URL>`). |
| `ANTIPHONY_ACTING_ACTOR` | Who the BFF says is acting. Stands in for a real session lookup. |

## Running it

```bash
# 1. core-api on :8787, via `wrangler dev` (configured in apps/core-api/.dev.vars)
npm run dev -w @antiphony/core-api

# 2. the reference app (serves the UI and the dev BFF together)
npm run dev -w @antiphony/reference
```

See the **[API overview](/api/overview/)** and **[Lexicon reference](/lexicons/reference/)** for the full set of XRPC methods.
