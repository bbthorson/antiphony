# audio-rendition on Cloudflare Containers

**Status:** complete, 2026-12-16. Cut over to the Cloudflare Container (`GET /health` reports
`rendition.backend: "container"`), Cloud Run fallback URL and workflow removed. Remaining
operator step: delete the `antiphony-core` GCP project in Google Cloud.

## 1. Why

`apps/audio-rendition` shells out to ffmpeg, which no Workers runtime can do, so it was the one
deployable on Google Cloud (Cloud Run `antiphony-audio-rendition`, project `antiphony-core`).
`specs/archive/cloudflare-migration.md` § The ffmpeg problem chose Cloud Run over Cloudflare
Containers because Containers was then a new runtime and deploy system. Moving it now means:

- **One provider, one deploy.** `wrangler deploy` of core-api builds and ships the image; the
  separate Cloud Run workflow, Workload Identity Federation, Artifact Registry and the GCP project
  all go away after cutover.
- **No public URL.** The container is reachable only from core-api through a Durable Object
  binding. The bearer token stays (defence in depth), but nothing on the internet can reach the
  service.
- **The open denoiser rides along.** RNNoise ships in the same image as `POST /denoise`
  (`specs/open-core-placement.md` § 4.2), so the move and the free-denoise promise land together.

## 2. Design

| Piece | Where |
| :--- | :--- |
| Image | `apps/audio-rendition/Dockerfile`, unchanged in shape; adds the RNNoise model at a pinned commit, sha256-checked, and a build-time `arnndn` smoke run |
| Container declaration | `containers` in `apps/core-api/wrangler.jsonc`: `standard-1`, `max_instances: 4` (the spend cap Cloud Run's `--max-instances 4` was) |
| Durable Object | `AudioRenditionContainer` in `apps/core-api/src/adapters/outbound/rendition/container.ts`, migration tag `v2` |
| Routing | A fixed pool of four DO names (`instance-0`…`instance-3`), picked at random per request: stateless jobs, so any instance will do |
| Lifecycle | The DO starts the container on first request with an allowlisted env (`CONTAINER_ENV_KEYS`), polls `/health` until ready, and lets it sleep after 10 minutes idle |
| Backend choice | `renditionServiceConfig()` in `rendition/http.ts`: the container when the `AUDIO_RENDITION` binding is bound **and** its env is complete; otherwise the `ANTIPHONY_RENDITION_SERVICE_URL` backend (Cloud Run) |
| Visibility | core-api `/health` reports `rendition: { backend, containerMissing? }`; composition logs a warning when the binding exists but is not selected |

The service code does not know which host it runs on: the same routes, the same bearer auth,
the same R2 access through the S3 API.

`wrangler deploy` builds the image, so the deploy job needs Docker and a token that can push
container images; the bundle check (`scripts/check-worker-bundle.mjs`) passes
`--containers-rollout=none` to stay Docker-free. Locally, `wrangler dev --enable-containers=false`
skips the container and falls back to the URL backend or to unavailable stages.

## 3. Cutover runbook

Deploying the config is **not** the cutover: without its secrets the container backend is not
selected and Cloud Run keeps serving.

1. Set the R2 keys as core-api Worker secrets — the same values Cloud Run reads from Secret
   Manager (`r2-access-key-id`, `r2-secret-access-key`), scoped to the one bucket:

   ```sh
   npx wrangler secret put R2_ACCESS_KEY_ID     -c apps/core-api/wrangler.jsonc
   npx wrangler secret put R2_SECRET_ACCESS_KEY -c apps/core-api/wrangler.jsonc
   ```

   `R2_ACCOUNT_ID` comes from the `R2_ACCOUNT_ID` repo variable through `deploy.yml`, and
   `SYSTEM_AUTH_TOKEN` is already a secret.
2. Confirm `GET https://api.antiphony.dev/health` reports `rendition.backend: "container"` and no
   `containerMissing`. If it still says `"url"`, `containerMissing` names what is absent.
3. Exercise it: process one post end to end (trim, waveform, denoise) and request one `mp3`
   rendition. Watch for 503s from the container DO in the Worker logs; the first request after
   idle pays a cold start.
4. Remove the `ANTIPHONY_RENDITION_SERVICE_URL` var from `wrangler.jsonc` (and its
   `RENDITION_SERVICE_TOKEN` secret, if set), so a missing container env fails visibly instead of
   quietly falling back.
5. Delete the Cloud Run service, `.github/workflows/deploy-audio-rendition.yml`, its Workload
   Identity Federation and Artifact Registry setup, and then the `antiphony-core` GCP project.
   Update `deploy/README.md`.

## 4. Follow-up: drop the R2 keys

The container still reaches R2 through the S3 API with stored keys, which is why it starts with
`enableInternet: true`. Cloudflare Containers can route a container's outbound HTTP back through
its Worker, where the `ANTIPHONY_R2` binding already exists. Routing R2 that way would remove the
last stored R2 credential in Antiphony and let the container run with internet access off. It is
left out of this change to keep the service code identical on both hosts until Cloud Run is gone.
