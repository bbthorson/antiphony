---
title: What is Antiphony?
description: An overview of the protocol and the open-core surface.
---

Antiphony is an MIT-licensed **headless audio service** and **AT Protocol lexicon** for call-and-response audio. One person publishes a **prompt** (the call) and listeners record **replies** (the response).

Antiphony owns the post-and-reply data model, content-addressed audio storage, and opt-in audio enrichment (transcription, denoising, silence trimming, waveforms, and mp3 renditions). It also supports private audio in permissioned **atproto spaces** and **remote posts** whose records live in another repo. End-user accounts, profiles, and sign-in stay with the calling app.

It sits behind podcaster audience questions, "leave a voice note" embeds, audio AMAs, and voicemail walls — and because the records follow open `dev.antiphony.*` lexicons, multiple apps and audio inboxes can build on the same format. [Vox Pop](https://voxpop.audio) was the first app built on it, Bardcast uses it with atproto spaces and remote posts, and this repo ships a minimal unbranded client (`apps/reference`) you can read and run.

Antiphony is **pre-1.0 (`0.x`)**. Tenants on `api.antiphony.dev` are provisioned by the operator (there is no self-serve signup yet), or you can [run your own](/self-hosting/quick-start/).

:::tip[The lexicon is the contract]
The most important thing Antiphony defines is a set of **AT Protocol lexicons** under the `dev.antiphony.*` namespace — chiefly `dev.antiphony.audio.post` and the `dev.antiphony.embed.audio` attachment. Every XRPC method and wire shape is derived from them. Start at [The Antiphony lexicons](/lexicons/overview/).
:::

## The one record at the center

Antiphony has a single canonical content record: `dev.antiphony.audio.post`. A post **without** a `reply` is a prompt (the root of a thread); a post **with** a `reply` is a reply. The audio rides in a `dev.antiphony.embed.audio` attachment; the machine transcript is platform enrichment lifted into the view at read time, never stored on the post itself. That one record, mirrored on `app.bsky.feed.post`'s field structure, is what makes the data portable and legible to AT Protocol tooling.

Replies aren't an open comment thread. Antiphony's call-and-response AppView **gates** them: a reply opens a **participant-only sub-thread** between the prompt's author and the responder, and only those two can continue it. That interaction rule — who may answer whom — is part of what Antiphony *is*, not something each app re-invents. See [reply gating](/api/overview/#reply-gating).

:::note
The reference deployment runs on **Cloudflare Workers**, with **Neon Postgres** for records and **R2** for audio, reached through swappable adapter interfaces. None of that is baked in: it replaced a Firestore + Cloud Storage + Cloud Run stack without a line of change to `packages/core` or to any route handler, which is the property the adapter layer exists to provide. See [Architecture](/introduction/architecture/).
:::

## What's in the open core

- **Hono HTTP service** at `apps/core-api/` — the `/xrpc/dev.antiphony.*` XRPC surface and the `GET /api/v1/audio` playback proxy.
- **Typed XRPC client** at `packages/client/` (`@phonicfactory/antiphony-client`) — framework-free XRPC client with WebCrypto ES256 service-auth signing.
- **Service bindings** at `packages/core/` — pure TypeScript services (`AudioPostService`, `AudioProcessingService`, `StorageService`, …) with pluggable dependency interfaces. Swap in your own backend without touching the route layer.
- **Shared types and Zod schemas** at `packages/shared/` — records, views, webhook verification, and request codecs mirrored to the lexicons.
- **Lexicons** at `lexicons/dev/antiphony/` — the portable AT Protocol record and XRPC method definitions.

## What's intentionally not in the open core

The core stops at the infrastructure boundary. Product, UX, and **identity** decisions belong to the calling application: accounts, profiles, sign-in, embeds, telephony, teams, and billing. Different apps can make those choices differently while sharing the same call-and-response model underneath (the post/reply shape, reply gating, spaces, and the audio embed).

Antiphony holds no actor or profile record. Author identity travels with each post as opaque `authorId` / `authorDid` facets that the calling app asserts per request, and the app joins display names, avatars, and handles back on. See [service auth](/api/overview/#authentication).

The protocol has no "organization" primitive, either: grouping people into teams is product machinery an app layers on top. The core treats any `orgId` it sees as an opaque scoping key, nothing more. The tenancy boundary the core *does* enforce is the **origin app** (`originAppId`), derived from the calling app's own credential — see [multi-tenancy](/introduction/architecture/).

## Who is this for?

- **Self-hosters** who want a ready-made audio call-and-response backend instead of building one.
- **App builders** putting their own surface — mobile app, audio inbox, embed, bot, static site — on top of the public API or the lexicons.
- **Contributors** who want to extend the API surface, evolve the lexicons, or write an adapter set for a backend the core doesn't ship.

## Where next?

- New to the project? Read the [architecture overview](/introduction/architecture/).
- Want the contract? [The Antiphony lexicons](/lexicons/overview/).
- Want to run it locally? [Quick start](/self-hosting/quick-start/).
- Building your own surface on the core? [Build your own app](/build-your-own/overview/).
- Building against the API? [API reference](/api/overview/).
