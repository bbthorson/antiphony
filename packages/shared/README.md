# @phonicfactory/antiphony-shared

Shared types, Zod schemas, and request/response codecs for [Antiphony](https://github.com/phonicfactory/antiphony) — open infrastructure and an AT Protocol lexicon for audio call-and-response.

This is the contract package: the same Zod schemas that validate the wire format in `apps/core-api`, mirror the `dev.antiphony.*` lexicons, and type any client built on the public API. If you're building against Antiphony, this is what you import.

Docs: **<https://docs.antiphony.dev>** — start with [the lexicons](https://docs.antiphony.dev/lexicons/overview/).

## Install

```bash
npm install @phonicfactory/antiphony-shared zod
```

`zod` is the only runtime dependency and the peer of every validation schema.

## Dual ESM/CJS

Ships both ESM and CommonJS builds with correct type resolution under `node16`/`nodenext` and bundlers (verified with [`@arethetypeswrong/cli`](https://github.com/arethetypeswrong/arethetypeswrong.github.io)). `import` and `require` both resolve to the right artifact.

## Exports

```ts
import { AudioPostRecordSchema, AudioPostViewSchema } from '@phonicfactory/antiphony-shared';
```

The root re-exports everything below: every `types/*` module, the codecs, NSIDs, errors, utils and observability. Granular subpaths are available too:

| Subpath | What's in it |
| :--- | :--- |
| `@phonicfactory/antiphony-shared` | Everything: all the `types/*` modules, `api-codecs`, `nsid`, `errors`, `utils`, `observability`. |
| `@phonicfactory/antiphony-shared/api-codecs` | Request/response Zod codecs for the REST surface. |
| `@phonicfactory/antiphony-shared/nsid` | The `dev.antiphony.*` NSID constants. |
| `@phonicfactory/antiphony-shared/errors` | Shared error types and helpers. |
| `@phonicfactory/antiphony-shared/utils` | Pure shared utilities (projection/date/sanitization helpers), and `receiveWebhook` and `verifyWebhookSignature` for webhook receivers. |
| `@phonicfactory/antiphony-shared/observability` | Logging/error-reporting helpers (`./observability/report-error` for just the reporter). |
| `@phonicfactory/antiphony-shared/types/*` | Individual type modules: `audio`, `blob`, `deletion`, `dids`, `processing`, `records`, `remote-posts`, `spaces`, `stats`, `url`, `webhooks`. |

## The records this models

- **`dev.antiphony.audio.post`** — the single canonical content record. A post without a `reply` is a prompt; with a `reply` it's a reply.
- **`dev.antiphony.embed.audio`** — the audio attachment (stored record + hydrated view with a playback URL through the core's audio proxy).
- **`dev.antiphony.audio.transcript`** — platform-enrichment transcript, lifted into the embed view at read time.
- **`dev.antiphony.actor.profile`** — the portable actor-profile shape. Lexicon-only: the core never stores it; the calling app owns profile data.

A stored post may also carry a **space placement** (`SpacePlacementSchema` in `types/spaces`: space type, space key and author segment), when it lives in an atproto space rather than flat. It is storage-layer, like `originAppId`: not in the lexicon, not in the record CID, and visible only through the post's `at://` URI. See [`specs/spaces.md`](https://github.com/phonicfactory/antiphony/blob/master/specs/spaces.md).

It also models what the API returns around those records: remote posts (`types/remote-posts`, audio whose record lives in another repo), tenant stats (`types/stats`), deletion (`types/deletion`), and the webhook events with `receiveWebhook` for receivers (`types/webhooks`, [receiver guide](https://docs.antiphony.dev/build-your-own/overview/#verify-the-signature)).

See the [lexicon reference](https://docs.antiphony.dev/lexicons/overview/) for the full contract.

## License

MIT
