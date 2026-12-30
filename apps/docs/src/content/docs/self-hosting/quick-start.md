---
title: Quick start
description: Run Antiphony's core locally on the Workers runtime against a Postgres database.
---

This guide gets you from a fresh clone to a running `/xrpc/*` service on the same runtime the hosted deployment uses.

:::note[What changed]
Antiphony used to ship a Firestore-backed composition root and a Firebase-emulator quick start. It no longer does. The core runs on **Cloudflare Workers** against **Postgres** for records and an **R2 bucket** for audio blobs, and `wrangler dev` simulates the Cloudflare bindings on your machine — so there are no emulators to install and no JDK to have on your PATH. The one thing it cannot simulate is the database.
:::

## Prerequisites

- **Node.js 26+** (see `.nvmrc`)
- **A Postgres database reachable over HTTPS.** The SQL client is `@neondatabase/serverless` in HTTP mode, which POSTs to `https://<host>/sql` rather than opening a TCP connection — so a plain `localhost` Postgres will not answer it. A free [Neon](https://neon.tech) branch is the path of least resistance, and using a throwaway branch per developer is the intended shape.
- **A domain you control**, serving a `did:web` document over HTTPS — see [step 3](#3-pin-your-tenants-app-did). This is the one prerequisite you can't fake locally.

:::tip[Want a different Postgres?]
`SqlClient` is a one-method port. Pointing it at an ordinary wire-protocol driver (`pg`, `postgres.js`) is a single adapter file and lets any Postgres work, including a local one. See [Architecture § the seam that matters](/introduction/architecture/#the-seam-that-matters).
:::

## 1. Clone and install

```bash
git clone https://github.com/phonicfactory/antiphony.git
cd antiphony
npm install
```

## 2. Create the database

Apply the schema to an empty database. Each migration runs in its own transaction, so a failed apply rolls back whole and the ledger never records a file that did not run:

```bash
DATABASE_URL="$DATABASE_URL" npm run migrate -w @antiphony/core-api
```

Five tables come out of it — `posts`, `audio_transcripts`, `idempotency_keys`, `rate_limits` and `spaces` — plus the `schema_migrations` ledger. Two properties are worth knowing because they are enforced rather than conventional — the query facets (`author_id`, `kind`, `cid`, …) are **generated columns** off the record JSON, so they cannot drift from it, and the "a reply has a parent and a root author; a prompt has neither" invariant is a **check constraint**, not just a Zod refinement.

:::note[A numbered migration chain with a ledger]
The schema is the numbered files in `apps/core-api/migrations/`, applied in filename order. Every applied file is recorded, with a checksum, in a `schema_migrations` table, so `migrate` is safe to re-run: it applies only what is pending and is a no-op when the database is current. After pulling a release that adds a migration, run the same command again.

- `-- --dry-run` lists what is pending without applying it.
- An applied file must never be edited. The checksum turns an edit into a hard error rather than a silent no-op.
- There are no down-migrations. Undo a change with a new forward migration.
- A database that already has the schema from before the ledger existed (applied by hand from the old `db/schema.sql`) needs a one-time `-- --baseline --until 0001` (or the last later file you also applied by hand), then a plain `migrate` for the rest. Without `--until`, every pending file would be recorded as applied without running. Add `--dry-run` to preview. Never baseline an empty database.

How to write a migration is in `apps/core-api/db/README.md`.
:::

## 3. Publish your app DID

Every tenant is identified by its **AT Protocol DID** (`did:web:...` or `did:plc:...`), which is both its authentication identity (`iss` in every service-auth JWT) and its `at://` authority (`at://<your-app-did>/dev.antiphony.audio.post/<rkey>`).

Generate a P-256 keypair and serve a DID document at `https://<your-domain>/.well-known/did.json` with a `#atproto` Multikey `verificationMethod` and `#atproto_space_host` service entry:

```json
{
  "@context": [
    "https://www.w3.org/ns/did/v1",
    "https://w3id.org/security/multikey/v1"
  ],
  "id": "did:web:<your-domain>",
  "verificationMethod": [
    {
      "id": "did:web:<your-domain>#atproto",
      "type": "Multikey",
      "controller": "did:web:<your-domain>",
      "publicKeyMultibase": "z..."
    }
  ],
  "service": [
    {
      "id": "#atproto_space_host",
      "type": "AtprotoSpaceHost",
      "serviceEndpoint": "https://<your-antiphony-host>"
    }
  ]
}
```

:::caution[HTTPS-only resolution]
`did:web` resolution is **HTTPS-only** by specification, so `did:web:localhost%3A8787` cannot resolve. Use a domain you control (or a `did:plc`).
:::

## 4. Configure and start `core-api`

Worker secrets are not environment variables, so local config goes in `apps/core-api/.dev.vars` (gitignored) rather than your shell. Create it:

```bash
# apps/core-api/.dev.vars
DATABASE_URL="postgresql://…@ep-….neon.tech/neondb?sslmode=require"
ANTIPHONY_ALLOWED_APP_DIDS="did:web:your-domain.example"
ANTIPHONY_PUBLIC_BASE_URL="http://localhost:8787"
```

Then:

```bash
npm run dev
```

That runs `wrangler dev`, which serves on `http://localhost:8787` and simulates the R2 bucket, the KV namespace, the queue, and the rate-limit Durable Object locally. Smoke test:

```bash
curl http://localhost:8787/health
# → {"ok":true,"sha":"dev","deployedAt":null,
#    "backend":"postgres","records":"empty","blobs":"empty"}
```

`ANTIPHONY_PUBLIC_BASE_URL` is required: the audio proxy streams bytes rather than redirecting, so `AudioEmbedView.url` is an absolute URL pointing back at this service.

## 5. Register your tenant and call XRPC

Use [`@phonicfactory/antiphony-client`](https://github.com/phonicfactory/antiphony/tree/master/packages/client) to sign ES256 ATProto inter-service JWTs and call `/xrpc/*`:

```ts
import { createAntiphonyClient, createServiceAuthSigner, importPrivateKeyPkcs8 } from '@phonicfactory/antiphony-client';

const privateKey = await importPrivateKeyPkcs8(process.env.ANTIPHONY_APP_PRIVATE_KEY!);
const client = createAntiphonyClient({
    baseUrl: 'http://localhost:8787',
    defaultActor: 'local-user-1',
    signServiceAuth: createServiceAuthSigner({
        iss: 'did:web:your-domain.example',
        aud: 'did:web:localhost',
        privateKey,
    }),
});

// 1. Register your allowlisted DID once (idempotent)
await client.registerTenant({ displayName: 'Local Dev' });

// 2. Upload audio (returns a content-addressed blob ref)
const { blob } = await client.uploadAudio({ bytes, contentType: 'audio/wav' });

// 3. Create the post
const { uri } = await client.createPost({
    text: 'What should we cover next?',
    embed: { $type: 'dev.antiphony.embed.audio', audio: blob },
});

// 4. Read it back, hydrated
const postId = uri.slice(uri.lastIndexOf('/') + 1);
const view = await client.getPost(postId);
```

:::note[Playback works locally now]
`embed.url` points at the **audio proxy** — `GET /api/v1/audio?url=blobs/…`, which streams bytes directly out of R2 — so `wrangler dev`'s simulated R2 serves it like any other object.

`trim`, `waveform` and RNNoise `denoise` run in `apps/audio-rendition`, which `wrangler.jsonc` runs as a Cloudflare Container. `wrangler dev` builds its image, so it needs Docker; without Docker, run `wrangler dev --enable-containers=false` and those stages settle `skipped`. See [Configuration § audio enrichment](/self-hosting/configuration/#audio-enrichment).
:::

The fastest way to see this loop in a browser is the [reference app](/build-your-own/reference-app/), which ships a small BFF that holds the token for you.

## Next steps

- Configure for production deploy — see [Configuration](/self-hosting/configuration/).
- Understand the records you're creating — see [The Antiphony lexicons](/lexicons/overview/).
- Browse the full endpoint surface — see [API reference](/api/overview/).
