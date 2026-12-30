# Antiphony

**Call-and-response audio infrastructure.** Antiphony is a headless service other
applications call to store and retrieve audio posts in an interoperable,
AT-Protocol-shaped format, plus audio enrichment (transcription, and opt-in
cleanup like denoising, trimming and waveform peaks). It can also process and
serve audio whose record lives in someone else's repo, including a permissioned
atproto space (*remote posts*). It owns the `dev.antiphony.*` data model, the
audio-embed lexicon, and the `/xrpc/*` surface applications build on. Docs:
[docs.antiphony.dev](https://docs.antiphony.dev).

## Status

- **Pre-1.0.** The API contract is `0.x` (versioned in
  [`apps/core-api/src/lib/service-info.ts`](apps/core-api/src/lib/service-info.ts)
  and the [`lexicons/`](lexicons/) documents). Every contract change is recorded
  in [`CHANGELOG.md`](CHANGELOG.md).
- **Deployed:** the API at `api.antiphony.dev` (a Cloudflare Worker) and the docs
  at `docs.antiphony.dev`. Tenants are allowlisted by app DID
  (`ANTIPHONY_ALLOWED_APP_DIDS`) and self-register via
  `dev.antiphony.tenant.register` — or [run your own](https://docs.antiphony.dev/self-hosting/quick-start/).
- **Published:** [`@phonicfactory/antiphony-shared`](https://www.npmjs.com/package/@phonicfactory/antiphony-shared)
  (the contract: Zod schemas, codecs, NSIDs),
  [`@phonicfactory/antiphony-client`](https://www.npmjs.com/package/@phonicfactory/antiphony-client)
  (typed XRPC client + ES256 service-auth signer), and
  [`@phonicfactory/antiphony-capture-kit`](https://www.npmjs.com/package/@phonicfactory/antiphony-capture-kit)
  (headless browser recording and playback), all `0.x`.
- **Consumers:** [Vox Pop](https://voxpop.audio) and Bardcast.

## Quickstart

Antiphony is called by an **application** (a BFF or worker), not directly by
end-user browsers. Every authenticated XRPC call carries a short-lived ES256/ES256K
AT Protocol inter-service JWT signed by the app's `#atproto` key, plus
`X-Antiphony-Acting-Actor` on user-scoped calls; see
[`specs/service-auth.md`](specs/service-auth.md).

```ts
import { createAntiphonyClient, createServiceAuthSigner, importPrivateKeyPkcs8 } from '@phonicfactory/antiphony-client';

const privateKey = await importPrivateKeyPkcs8(process.env.ANTIPHONY_APP_PRIVATE_KEY!);
const client = createAntiphonyClient({
  baseUrl: 'https://api.antiphony.dev',
  defaultActor: '<your-internal-user-id>',
  signServiceAuth: createServiceAuthSigner({
    iss: 'did:web:your-app.example',
    aud: 'did:web:api.antiphony.dev',
    privateKey,
  }),
});

// 1. Upload audio → content-addressed blob ref
const { blob } = await client.uploadAudio({ bytes, contentType: 'audio/webm' });

// 2. Create an audio post with that blob
const { uri } = await client.createPost({
  text: 'What should we cover next week?',
  embed: { $type: 'dev.antiphony.embed.audio', audio: blob },
  processing: { transcribe: true },
});

// 3. Fetch the hydrated view (playable embed.url, transcript, viewer state)
const view = await client.getPost(uri.slice(uri.lastIndexOf('/') + 1));
```

Further reading:

- [API overview](https://docs.antiphony.dev/api/overview/) — auth, spaces, remote posts, and limits
- [Lexicon reference](https://docs.antiphony.dev/lexicons/reference/) — generated from [`lexicons/`](lexicons/)
- [Self-hosting quick start](https://docs.antiphony.dev/self-hosting/quick-start/)
- [`deploy/README.md`](deploy/README.md) — deploying to Cloudflare
- [`specs/`](specs/README.md) — design specs, with their status

## Workspaces

| Package | Role |
| :--- | :--- |
| `packages/shared` (`@phonicfactory/antiphony-shared`) | Records, views, codecs, NSIDs — the published contract. Dual ESM/CJS build. |
| `packages/capture-kit` (`@phonicfactory/antiphony-capture-kit`) | Headless browser audio primitives for Antiphony clients (microphone recorder, playback hook, client-side waveform peaks). Dual ESM/CJS build. |
| `packages/tokens` (`@antiphony/tokens`) | Antiphony design system tokens — Two Voices duotone palette, typography, spacing, surface, and audio waveform variables. |
| `packages/core` (`@antiphony/core`) | Backend-free domain services + ports (hexagonal). No vendor SDK imports, lint-enforced. |
| `apps/core-api` (`@antiphony/core-api`) | Hono REST + XRPC API on Cloudflare Workers — wires `core` ports to Neon and R2 bindings, serves `/api/v1/*` and `/xrpc/*`. |
| `apps/docs` (`@antiphony/docs`) | Astro/Starlight docs site, deployed to the `antiphony-docs` Worker (see `wrangler.jsonc`). |
| `apps/audio-rendition` (`@antiphony/audio-rendition`) | The one service that is not a Worker: an ffmpeg container on Cloud Run that derives renditions into R2 and backs the `trim` / `waveform` stages. |
| `apps/reference` (`@antiphony/reference`) | Minimal Vite/React reference client that drives the published contract end to end. |
| `lexicons/dev/antiphony/` | AT Protocol lexicon definitions (`audio.*`, `embed.*`, `actor.profile`, `space.*`, `tenant.*`), records and XRPC methods. The source of truth for the contract. |

## Commands

```bash
npm install
npm run build        # build @phonicfactory/antiphony-shared (dual), @phonicfactory/antiphony-capture-kit (dual), bundle core-api (gen OpenAPI), and audio-rendition
npm run typecheck    # all workspaces
npm run lint         # all workspaces
npm run test         # all workspaces + root suites (eslint rules, lexicons, dependency ranges, design tokens)
npm run dev          # core-api on :8787 via `wrangler dev` (needs apps/core-api/.dev.vars)
npm run knip         # dead code/exports/deps sweep (CI gate with --treat-config-hints-as-errors)
```

## Releasing

`@phonicfactory/antiphony-shared` and `@phonicfactory/antiphony-capture-kit` are the two published packages.
Releases are cut by package-prefixed tag — `.github/workflows/release.yml` does the
publishing to npm, so no one needs npm credentials locally.

```bash
# 1. bump the version in the target package.json, land it on master
#    packages/shared/package.json -> "version": "0.15.0"
#    or packages/capture-kit/package.json -> "version": "0.3.0"
# 2. tag the merge commit and push the tag
git tag shared-v0.15.0 && git push origin shared-v0.15.0
# or
git tag capture-kit-v0.3.0 && git push origin capture-kit-v0.3.0
```

The workflow re-runs typecheck, lint, knip, test, and build, then asserts the tag
matches the selected package's `package.json` and that the version is unclaimed on
the registry, before publishing. A version with a prerelease identifier
(`shared-v0.15.0-rc.1`) publishes under the `next` dist-tag rather than `latest`.

`workflow_dispatch` runs the same pipeline with a `package` choice (`shared` or
`capture-kit`) and a `dry_run` input (default on) to validate a release without publishing.

Authentication is npm [trusted publishing](https://docs.npmjs.com/trusted-publishers)
over OIDC — there is no `NPM_TOKEN` secret. The trust policy on npmjs.com names
this repo **and the workflow filename**, so renaming `release.yml` breaks
publishing until the policy is updated. Note that a brand-new package name must be
published once manually (`npm publish -w @antiphony/<pkg> --access public`) before
its trusted publisher policy can be configured on npmjs.com.

Note that `CHANGELOG.md` tracks the **API contract** version, not package
releases; the two version lines are independent.

## Community

[CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) (report
vulnerabilities privately) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

## History

This repository was extracted from the Vox Pop monorepo with full git history
(`git filter-repo` over `packages/{core,shared}`, `apps/core-api`,
`lexicons/dev/antiphony`, `eslint-rules`). The extraction is complete: Vox Pop no
longer carries an in-repo copy of the platform. It calls the deployed API over
HTTP and consumes the published contract, pinning `@phonicfactory/antiphony-shared` exactly.
