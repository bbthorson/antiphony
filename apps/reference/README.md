# @antiphony/reference

The **neutral reference creation app** for the Antiphony contract — and its
acceptance harness. It drives the full loop against `@antiphony/core-api`
using `@phonicfactory/antiphony-client`, `@phonicfactory/antiphony-capture-kit`, and `@phonicfactory/antiphony-shared`:

```
record (mic) → POST /xrpc/dev.antiphony.audio.uploadAudio → build embed.audio
            → POST /xrpc/dev.antiphony.audio.createPost → GET /xrpc/dev.antiphony.audio.getPost → render hydrated view
```

It is deliberately **unbranded**. The point is to prove the *protocol* is
usable by a client that carries no product's design language.

## The dev BFF (`server/dev-bff.ts`)

Antiphony authenticates **applications** with short-lived ES256 AT Protocol
inter-service JWTs signed by the app's `#atproto` key — whoever holds that
private key can act as any user in that tenancy, so it must never reach a
browser bundle.

Instead the browser calls `/xrpc/*` on its **own** origin, and a small Vite
middleware signs each request and attaches the acting-actor assertion
server-side:

```
browser ──/xrpc/*──▶ dev BFF ──Authorization: Bearer <ES256 JWT>──▶ core-api
                               X-Antiphony-Acting-Actor: <your user id>
```

Server-side env deliberately carries **no `VITE_` prefix**, because Vite only
inlines `VITE_`-prefixed vars into the client bundle — the signing key stays
out of it by construction.

## Run it (local stack)

Two terminals from the repo root. Requires a Postgres database reachable over
HTTPS (e.g. a Neon branch) and an allowlisted, registered app DID.

```bash
# apps/core-api/.dev.vars
DATABASE_URL="postgresql://…@ep-….neon.tech/neondb?sslmode=require"
ANTIPHONY_ALLOWED_APP_DIDS="did:web:your-domain.example"
ANTIPHONY_PUBLIC_BASE_URL="http://localhost:8787"
```

```bash
# apps/reference/.env.local
ANTIPHONY_CORE_API_URL="http://localhost:8787"
ANTIPHONY_APP_DID="did:web:your-domain.example"
ANTIPHONY_APP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n..."
ANTIPHONY_ACTING_ACTOR="reference-user"
```

Then:

```bash
# 1. core-api on :8787 (wrangler dev)
npm run dev -w @antiphony/core-api

# 2. the reference app on :3002
npm run dev -w @antiphony/reference
```

Open <http://localhost:3002>, record, and watch it round-trip create → fetch → render.
