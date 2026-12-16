# Antiphony audio-rendition service.
#
# The one Antiphony deployable that is a container rather than a Worker, because
# it spawns `ffmpeg` and no Workers runtime can spawn a subprocess. It runs as a
# Cloudflare Container started by core-api (apps/core-api/wrangler.jsonc
# § Containers), and the same image runs anywhere else that runs a container.
# See specs/rendition-on-containers.md.
#
# Build from the REPO ROOT so the workspace install resolves:
#
#     docker build -f apps/audio-rendition/Dockerfile .

# ── build ─────────────────────────────────────────────────────────────────────
# `-bookworm-slim`, not `-slim`: from Node 26 the bare `-slim` tag is Debian 13
# (trixie), which would also move ffmpeg from 5.1 to 7.1. Node 22's `-slim` was
# bookworm, so pinning the codename keeps ffmpeg where it was. Move to trixie in
# its own change, with renditions compared before and after.
FROM node:26-bookworm-slim AS build

WORKDIR /app

# The npm this repo is verified against. Pinned explicitly rather than resolved,
# for the reason the root package.json records at length: production once built
# on a buildpack's own npm and an unreviewed bump to it broke prod.
RUN npm install --global npm@12.0.2

# Workspace manifests first, so a source-only change reuses the install layer.
COPY package.json package-lock.json ./
COPY apps/audio-rendition/package.json ./apps/audio-rendition/

# `--workspace` alone still installs the whole workspace graph in npm's
# lockfile-driven install, which is what we want here: the lockfile is the root
# one and resolving against a subset would ignore it.
RUN npm ci

COPY apps/audio-rendition ./apps/audio-rendition

RUN npm run build --workspace @antiphony/audio-rendition

# Fail the build rather than ship an artifact that cannot start.
RUN test -s apps/audio-rendition/dist/index.js

# ── runtime ───────────────────────────────────────────────────────────────────
FROM node:26-bookworm-slim AS runtime

# ffmpeg, and the ASSERTION that it landed.
#
# This is the half that actually prevents shipping a broken image. The service
# spawns a bare `ffmpeg` off PATH and nothing in package.json declares one — as
# a Firebase Function that worked only because Google's Node runtime image
# happened to ship the binary, and `node:26-bookworm-slim` does not. Without the assert,
# a failed or renamed package produces an image that builds green, starts green,
# answers /health green, and 502s on the first cache miss — which on this
# workload could be weeks later, and presents as a caller hearing nothing.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ffmpeg tini \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -version

# ── RNNoise model, for the /denoise stage ─────────────────────────────────────
#
# ffmpeg's `arnndn` filter has no built-in model; it needs an `.rnnn` file.
# `leavened-quisling` is the "voice" signal against "general" noise in the
# rnnoise-models table: voice rather than speech keeps laughter and other
# non-speech human sounds, and general noise covers the rooms and streets
# listener replies are recorded in.
#
# Pinned to a commit AND a sha256, so neither a moved branch nor a swapped file
# can change what ships. The repository states the model files are not subject
# to copyright. ADD from a URL lands root-only (0600), and this service runs as
# `node`, so the chmod is load-bearing.
#
# The last line is the assertion that matters: it runs the filter with the
# model, which fails the build if this ffmpeg lacks `arnndn` or cannot parse the
# file — the same "never ship an image that 502s later" rule as the ffmpeg
# install above.
ARG RNNOISE_MODELS_COMMIT=3eee541a283fd3b8f81b85b1748e3b9ccbefa04d
ADD https://raw.githubusercontent.com/GregorR/rnnoise-models/${RNNOISE_MODELS_COMMIT}/leavened-quisling-2018-08-31/lq.rnnn /opt/rnnoise/lq.rnnn
RUN echo "1957528b752799fddf06270bc5469af7cf54c3badc358544ae2abed730943ff9  /opt/rnnoise/lq.rnnn" | sha256sum -c - \
    && chmod 0755 /opt/rnnoise && chmod 0444 /opt/rnnoise/lq.rnnn \
    && ffmpeg -hide_banner -loglevel error -f lavfi -i anullsrc=r=48000:cl=mono -t 0.1 \
        -af arnndn=m=/opt/rnnoise/lq.rnnn -f null -

WORKDIR /app

# The bundle is self-contained — no node_modules in the runtime image at all,
# which is the point of bundling. Everything this service imports at runtime is
# inlined; `ffmpeg` is the one dependency that is not, and it is above.
COPY --from=build /app/apps/audio-rendition/dist ./dist

ENV NODE_ENV=production
EXPOSE 8080

# tini as pid 1 so the default SIGTERM disposition applies and the container
# stops promptly. A process running as pid 1 gets no default signal handling
# from the kernel, so a SIGTERM it has installed no handler for is discarded
# and the platform waits out its grace period before SIGKILL.
#
# There is no graceful drain here, deliberately. A transcode cannot be drained
# in any useful window, and there is nothing to lose by dropping one: the caller
# treats a failure as "no rendition yet" and the work is idempotent, so the next
# request rebuilds it.
# Run as the unprivileged `node` user included in node:26-bookworm-slim: the
# service spawns `ffmpeg` on downloaded audio and holds R2 write credentials,
# and only writes temp workdirs under os.tmpdir().
USER node

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
