---
title: Build your own app
description: What the open core gives you, and how to build your own surface on top of it.
---

Antiphony is the infrastructure, not the app. It gives you the call-and-response building blocks — audio posts, replies, per-request actor/DID attribution, transcription — and you build the experience, including accounts and profiles. [Vox Pop](https://voxpop.audio) is one app built on it; this repo ships another (`apps/reference`). Nothing stops you from building a third — a mobile client, a custom embed, a Slack bot, a static site that lists a creator's prompts, a call-in voicemail wall.

This page covers **what the core gives you** and the **getting-started path** for building against it. For a worked example, see the [reference app walkthrough](/build-your-own/reference-app/).

## What the open core gives you

| Capability | Where it lives | What you call |
|---|---|---|
| **Audio upload & playback** | `apps/core-api` audio routes | `POST /api/v1/audio/upload` (content-addressed — returns a blob ref, not a URL, optionally scoped to an [atproto space](/api/overview/#private-audio-in-a-space)) and `GET /api/v1/audio` (streams stored audio with byte-range support and optional mp3 renditions: stable URL for public audio, signed expiring URL for audio in a space). |
| **Audio posts (call & response)** | `posts` service | A creator publishes a **prompt** (an `audio.post` with no `reply`); the audience records **replies** (`audio.post`s with a `reply` StrongRef). `POST /api/v1/posts`, `GET /api/v1/posts`, `GET /api/v1/posts/{postId}`, `GET /api/v1/posts/{postId}/replies`. |
| **Audio enrichment** | platform processing | Opt-in, out-of-band processing over a post's audio: **transcription** (`dev.antiphony.audio.transcript`), **denoising**, silence **trimming**, and **waveform** generation. Request stages in the `processing` opt-in on `POST /api/v1/posts` (at create) or `PATCH /api/v1/posts/{postId}` (post-hoc); results are **lifted into the embed's view** at read time — no extra call. Enrichment runs out of band, so you can also opt into a **push** when a stage settles (see [Receiving enrichment webhooks](#receiving-enrichment-webhooks)) instead of polling. See [Configuration](/self-hosting/configuration/#audio-enrichment) for wiring providers. |
| **Public REST & XRPC API** | `apps/core-api` | The `/api/v1/*` REST and `/xrpc/dev.antiphony.*` XRPC surfaces with a consistent auth + envelope contract. See the [API reference](/api/overview/). |
| **AT Protocol lexicons** | `lexicons/` + `packages/shared` | MIT-licensed `dev.antiphony.*` records — `audio.post`, `embed.audio`, `audio.transcript`, plus the lexicon-only `actor.profile` (never stored by the core) — and the Zod schemas that mirror them. See [The Antiphony lexicons](/lexicons/overview/). |
| **Capture primitives** | `packages/capture-kit` (`@antiphony/capture-kit`) | Headless React hooks for the browser side: a mic recorder, a playback hook, and the waveform helper that produces lexicon-shaped peaks. Renders nothing, styles nothing, uploads nothing. See [the capture kit](/build-your-own/capture-kit/). |

:::note
Some capabilities are split: the open core ships the **lexicon definitions and the pure record→lexicon transform**, while the PDS I/O and OAuth client (the publishing side of AT Proto) live in the hosted layer. The [lexicons](/lexicons/overview/) document the records; the [architecture](/introduction/architecture/) documents the seam.
:::

## Start from the example app you can actually run

The example to learn from lives **right here in this repo**: `apps/reference`, a small Vite + React SPA that records audio, uploads it, creates a post, and renders the hydrated view — with a ~40-line BFF holding the service token so the browser never sees it. It is deliberately **unbranded** — the point is to prove the *protocol* is usable by a client carrying no product's design language. It depends on nothing a hosted product keeps private: same public endpoints, same `@antiphony/shared` types.

If you can build `apps/reference`, you can build your own surface. The [reference app walkthrough](/build-your-own/reference-app/) reads it top to bottom.

## Getting-started path

1. **Run the core locally.** Follow the [quick start](/self-hosting/quick-start/) to get `/api/v1/*` serving on `localhost:8787`.
2. **Authenticate.** Your app presents its own **service token** and asserts which of its users is acting. That is the only path — there is no end-user sign-in against Antiphony. See [Authentication](/api/overview/#authentication).

   Because the token authenticates the *application*, anyone holding it can act as any user in your tenancy, so it must stay server-side: calls to Antiphony come from your backend, never from a browser. That's the shape [`apps/reference`](/build-your-own/reference-app/) demonstrates.
3. **Upload audio, then create a post.** Max 25 MB, and the MIME type must be one core-api accepts — see [Limits](/api/overview/#limits).
   ```bash
   AUTH=(-H "Authorization: Bearer $TOKEN" -H "X-Antiphony-Acting-Actor: $YOUR_USER_ID")

   # upload hashes the bytes and returns a canonical blob ref
   curl -X POST $BASE/api/v1/audio/upload "${AUTH[@]}" -F "file=@clip.wav;type=audio/wav"
   # → { "success": true, "data": { "blob": { "$type": "blob", "ref": { "$link": "<cid>" }, "mimeType": "audio/wav", "size": 12345 } } }

   curl -X POST $BASE/api/v1/posts "${AUTH[@]}" \
     -H "Content-Type: application/json" \
     -d '{ "text": "Ask me anything", "embed": { "$type": "dev.antiphony.embed.audio", "audio": <blob from above> } }'
   ```
4. **Read it back and render it.** `GET /api/v1/posts/{postId}` returns a hydrated view — the post, an opaque `authorId` (your own user id, for you to join display identity onto), the audio embed with a signed playback URL, the lifted transcript (when ready), and per-viewer state. Drop that payload into your own UI.
5. **Thread replies.** A reply is a post whose `reply.root`/`reply.parent` point at the prompt; list them with `GET /api/v1/posts/{postId}/replies`. Replies are gated to a participant-only sub-thread — check `viewer.canReply` on the view before showing a reply control (see [reply gating](/api/overview/#reply-gating)).

## Receiving enrichment webhooks

Enrichment runs **out of band**: a create or `PATCH` returns as soon as the work is queued, and the stages settle later on the worker's clock. You have two ways to learn a result landed:

- **Pull** — re-read `GET /api/v1/posts/{postId}` and diff its `processing` state. Always available, but laggy and wasteful (most reads find nothing changed).
- **Push** — have the core POST you a small signed webhook the moment each stage reaches a terminal state (`ready` / `failed` / `skipped`). No polling; you act on the push and only fetch the artifact when you actually want it.

The webhook is an **accelerator, not a source of truth**. The authoritative record is always the post's `processing` state in the view; the push just makes the common case fast. Delivery is **best-effort**, so your receiver must still be able to reconcile from the view — a dropped webhook is a latency regression, never lost data.

Wiring is per tenant and done by the **operator**, not through an API call: they set your receiver URL and a shared secret (see [webhook configuration](/self-hosting/configuration/#stage-settled-webhooks)). A tenant with none configured simply gets no webhooks.

### The payload

One POST per stage that settles, `Content-Type: application/json`:

```json
{
  "type": "stage.settled",
  "postId": "3kb2…",
  "uri": "at://did:web:voxpop.audio/dev.antiphony.audio.post/3kb2…",
  "originAppId": "voxpop",
  "stage": "transcribe",
  "status": "ready",
  "occurredAt": "2026-07-19T14:03:11.204Z"
}
```

- `type` is `stage.settled` for these events. The same URL also receives `post.deleted` (below), and `remote.gone`, `remote.changed` and `remote.recheck_requested` for [remote posts](/api/overview/#posts-held-in-another-repo), so branch on it.
- `uri` names the post on every event. `postId` is there for a post Antiphony holds and absent for a remote post, whose record key alone isn't unique.
- `stage` ∈ `denoise | trim | transcribe | waveform`; `status` ∈ `ready | failed | skipped` (`pending` never fires — it isn't a settle).
- `occurredAt` is the server settle time, for ordering and replay detection.
- The **artifact itself** (transcript text, signed URL, waveform peaks) is deliberately **not** included. The status tells you whether it's worth fetching; the hydrated view (`GET /api/v1/posts/{postId}`) is where you fetch it. A `waveform: skipped` needs no follow-up at all; a `transcribe: ready` invites one, on your terms.

### Verify the signature

Every request carries `X-Antiphony-Signature: sha256=<hex>`, an HMAC-SHA256 of the **raw request body** keyed by your webhook secret. `@antiphony/shared` ships the check and the payload schemas, so you don't write either: `verifyWebhookSignature` recomputes the HMAC over the exact bytes you received and compares in constant time (it uses WebCrypto, so it runs on Workers, Node 22 and in browsers), and `WebhookEventSchema` parses the body into a union discriminated on `type`.

```ts
import { Hono } from 'hono';
import {
  verifyWebhookSignature,
  WebhookEventSchema,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_SIGNATURE_HEADER,
} from '@antiphony/shared';

const app = new Hono<{ Bindings: { ANTIPHONY_WEBHOOK_SECRET: string } }>();

app.post('/hooks/antiphony', async (c) => {
  // Read the body once, as bytes, and verify BEFORE parsing anything.
  const rawBody = await c.req.arrayBuffer();
  const ok = await verifyWebhookSignature({
    secret: c.env.ANTIPHONY_WEBHOOK_SECRET,
    rawBody,
    signatureHeader: c.req.header(WEBHOOK_SIGNATURE_HEADER),
  });
  if (!ok) return c.body(null, 401);

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return c.body(null, 400);
  }

  // A type this version of the schemas doesn't know is a newer event, not an
  // error: acknowledge it so it isn't retried or logged as a rejection.
  const type = (json as { type?: unknown } | null)?.type;
  if (typeof type !== 'string' || !(WEBHOOK_EVENT_TYPES as readonly string[]).includes(type)) {
    return c.body(null, 202);
  }

  const parsed = WebhookEventSchema.safeParse(json);
  if (!parsed.success) return c.body(null, 400);
  const event = parsed.data;

  if (event.type === 'stage.settled') {
    // Latest wins for (event.uri, event.stage), ordered by event.occurredAt.
  }
  // ...and handle post.deleted, remote.gone, remote.changed and
  // remote.recheck_requested the same way, narrowing on event.type.
  return c.body(null, 204);
});
```

Verify over the **raw body**, before any JSON parse and re-serialize — a reparsed body's bytes (key order, whitespace) won't match, which is why the handler reads `arrayBuffer()` once and parses from those same bytes. The schemas ignore keys they don't know, so a field added later won't break you. Staleness checks use `occurredAt` from the signed body, not the unsigned `X-Antiphony-Timestamp` header; reject a request whose `occurredAt` is far from now to blunt replay.

Answer any 2xx once you've accepted an event. The core makes up to three attempts, 3 seconds each, 200 ms apart, and retries only on a network error, a timeout, a 5xx, a 429 or a 408. Any other non-2xx, a redirect included, is logged and not retried.

### Dedupe by "latest wins", not "seen before"

The same stage's webhook can arrive more than once, and "already saw this" is the wrong test: a byte-mutating stage re-running legitimately settles a derived stage (`transcribe` / `waveform`) a second time — `ready → pending → ready` — and that second `ready` describes the **recomputed** artifact, a new correct event, not a duplicate to suppress. Treat each event as **latest-wins for `(uri, stage)`**, using `occurredAt` as the tiebreaker, rather than ignoring anything you've seen before.

### Deleted posts

Each post you [delete](/api/deleting/) sends one more event to the same URL, signed the same way:

```json
{
  "type": "post.deleted",
  "originAppId": "voxpop",
  "postId": "3kb2…",
  "uri": "at://…",
  "kind": "reply",
  "occurredAt": "2026-10-20T14:03:11.204Z"
}
```

Its `X-Antiphony-Event-Id` is `{postId}:deleted`; a post is deleted once, so seeing it twice is a duplicate. It's best-effort like the stage events, and the response to your delete call already lists everything it removed.

## Where next?

- [Reference app](/build-your-own/reference-app/) — the worked `apps/reference` walkthrough.
- [The Antiphony lexicons](/lexicons/overview/) — the records behind every payload above.
- [API reference](/api/overview/) — auth, envelope, and the full endpoint surface.
- [Architecture](/introduction/architecture/) — the route → service → dependency seams you'd extend.
