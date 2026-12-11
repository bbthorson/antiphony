import { httpsUrl } from '@antiphony/shared/types/url';
import { looksLikePrivateKeyHex, looksLikePublicKeyMultibase } from './service-key.js';

/**
 * App-level config for core-api.
 *
 * `PDS_HOST` is the host an app DID's custody service endpoint must point at
 * for its pin to validate (the "custody claim is true" check in
 * `validateAllPins`) — `#atproto_space_host`, or legacy `#atproto_pds`. This is
 * Antiphony's own API host — the thing a tenant's `did:web` document must name
 * for us to accept custody of its repo.
 *
 * The var name is now narrower than what it gates, and is kept because renaming
 * it is a coordinated config change across `wrangler.jsonc`, CI, and any
 * self-hoster's environment — for no behavioural gain. See `custodyService()`.
 * Unset ⇒ the host-match check is skipped (endpoint existence is still
 * required); boot logs a warning so that's an explicit, visible choice.
 */
export const APP_CONFIG = {
    PDS_HOST: process.env.ANTIPHONY_PDS_HOST || undefined,
} as const;

/**
 * Configuration whose absence must stop a deployment rather than degrade it.
 *
 * Deliberately short. A var belongs here only when nothing else would report
 * its absence: `SYSTEM_AUTH_TOKEN` and `ANTIPHONY_APP_TOKENS` already fail
 * closed per request with their own log lines, `ANTIPHONY_R2_BUCKET` has a
 * default, and `ANTIPHONY_PDS_HOST` and `ANTIPHONY_RENDITION_SERVICE_URL` are
 * optional by design. Adding a var that some other check already covers buys
 * nothing and makes a deployment brittle for no reason.
 */
const REQUIRED_VARS = ['ANTIPHONY_PUBLIC_BASE_URL', 'ANTIPHONY_PDS_HOST'] as const;

/**
 * Throw unless every required var is present.
 *
 * ## Why this exists
 *
 * `ANTIPHONY_PUBLIC_BASE_URL` was unset on the deployed service from
 * 2026-08-16T21:15 until 2026-08-17. `audioPlaybackUrl` returned null, so every
 * post view hydrated with NO `embed` and no audio was reachable by any
 * consumer — for a day, unnoticed. The value was documented as required and the
 * code merely logged and degraded, which is the combination that let it survive:
 * a per-hydration error log is indistinguishable from noise, and the response
 * stayed a 200.
 *
 * So: reported once, at startup, by refusing to start.
 *
 * ## Why it reads `process.env`
 *
 * Because that is what `publicBaseUrl()` reads. A check that consults a
 * different source than the consumer can pass while the consumer still sees
 * nothing, which would be a worse failure than no check — it would prove the
 * wrong thing. On Workers this is populated from `vars` and secrets (the compat
 * date in wrangler.jsonc is what buys that), verified as available at module
 * scope, not only inside a handler.
 *
 * ## Why this is not the boot gate that was deleted
 *
 * That gate resolved every tenant's `did:web` document over the network before
 * serving, so a DNS blip became an outage and a restart was the only thing that
 * re-checked custody. This is a local read of already-loaded configuration: no
 * I/O, no dependency on anything outside the isolate, and nothing that can fail
 * intermittently. It can only fail the same way twice.
 */
export function assertRequiredConfig(env: NodeJS.ProcessEnv = process.env): void {
    const missing = REQUIRED_VARS.filter((name) => !env[name]?.trim());
    if (missing.length > 0) {
        throw new Error(
            `[app-config] missing required configuration: ${missing.join(', ')}. ` +
                'Set it under "vars" in apps/core-api/wrangler.jsonc and redeploy. ' +
                'If it IS set there and this still fires, suspect process.env population ' +
                'rather than the value — see the compatibility_date note in that file.',
        );
    }

    // Present is not the same as usable. `audioPlaybackUrl()` concatenates this
    // value into `AudioEmbedView.url`, which the contract now restricts to
    // http(s) — so a base URL with no scheme, or a stray `javascript:`, turns
    // every post view carrying audio into a hydration failure. That is the same
    // class of outage the presence check above exists for (quiet, read-path,
    // one-config-edit away), so it is caught the same way: at startup, by
    // refusing to start, rather than per request.
    const baseUrl = env.ANTIPHONY_PUBLIC_BASE_URL?.trim();
    if (baseUrl && !httpsUrl().safeParse(baseUrl).success) {
        throw new Error(
            `[app-config] ANTIPHONY_PUBLIC_BASE_URL is not an absolute http(s) URL: ${JSON.stringify(baseUrl)}. ` +
                'It is concatenated into the playback URL on every post view, and the ' +
                'contract restricts that field to the http/https schemes.',
        );
    }

    // A legacy playback secret short enough to guess would make every v1 URL
    // forgeable, and the proxy still accepts v1 while it is set. Refuse to start
    // rather than verify with it.
    const secret = env.ANTIPHONY_PLAYBACK_SECRET?.trim();
    if (secret && secret.length < PLAYBACK_SECRET_MIN_LENGTH) {
        throw new Error(
            `[app-config] ANTIPHONY_PLAYBACK_SECRET must be at least ${PLAYBACK_SECRET_MIN_LENGTH} characters. ` +
                'It is only needed while v1 playback URLs may still be outstanding; delete it otherwise.',
        );
    }

    // The service key signs webhooks and playback URLs. A value with the wrong
    // SHAPE can never work, so it stops the deployment here rather than showing
    // up later as spaces being unavailable. A MISSING key does not: no setting
    // says a deployment hosts spaces, and refusing to start would take flat
    // audio down with them. Absence and a private/public mismatch (which needs
    // async key derivation) are reported by `/health` and `serviceIdentity()`.
    const signingKey = env.ANTIPHONY_SERVICE_SIGNING_KEY?.trim();
    if (signingKey && !looksLikePrivateKeyHex(signingKey)) {
        throw new Error(
            '[app-config] ANTIPHONY_SERVICE_SIGNING_KEY is not a 64-character hex P-256 private key. ' +
                'Generate one with `npm run generate:service-key -w @antiphony/core-api`.',
        );
    }
    for (const name of ['ANTIPHONY_SERVICE_PUBLIC_KEY', 'ANTIPHONY_SERVICE_PREVIOUS_PUBLIC_KEY'] as const) {
        const value = env[name]?.trim();
        if (value && !looksLikePublicKeyMultibase(value)) {
            throw new Error(`[app-config] ${name} is not a multibase Multikey (z…).`);
        }
    }

    // Security/operational guards: processing stubs and inline processing are for
    // dev and test environments only. A production deployment must never run stubs
    // or run background processing inline synchronously on the request isolate.
    if (env.NODE_ENV === 'production') {
        if (env.ANTIPHONY_PROCESSING_STUB === 'true' || env.ANTIPHONY_PROCESSING_INLINE === 'true') {
            throw new Error(
                '[app-config] ANTIPHONY_PROCESSING_STUB and ANTIPHONY_PROCESSING_INLINE are not permitted when NODE_ENV=production',
            );
        }
    }
}

/**
 * Absolute base URL this deployment is reachable at (e.g. `https://api.antiphony.dev`),
 * with no trailing slash.
 *
 * **Required for post views.** `AudioEmbedView.url` is `httpsUrl()` — an
 * absolute http(s) URL — and since the audio proxy streams bytes rather than
 * redirecting to a signed one, that value is now a URL pointing back at THIS
 * service. There is no longer an external signed URL to fall back on, so a
 * deployment without this cannot hydrate a post that has audio, and one whose
 * value is not http(s) fails the contract's own parse. `assertRequiredConfig()`
 * checks both at startup.
 *
 * Read lazily rather than captured at module load so tests and per-env config
 * take effect without a module reset — same reasoning as `service-auth.ts`.
 */
export function publicBaseUrl(): string | undefined {
    const raw = process.env.ANTIPHONY_PUBLIC_BASE_URL?.trim();
    return raw ? raw.replace(/\/+$/, '') : undefined;
}

/**
 * The legacy HMAC key for v1 playback URLs (`ANTIPHONY_PLAYBACK_SECRET`, a
 * Worker secret; lib/playback-signature.ts).
 *
 * Verification only. Playback URLs are now signed with the service key (v2),
 * and this secret has no say in whether spaces are available. While it is set
 * the proxy still accepts v1 URLs, so those handed out before v2 play until
 * they expire (an hour). Delete it after that; the code that reads it goes
 * next (specs/playback-signing-with-service-did.md § 4).
 *
 * Read lazily, like `publicBaseUrl()`.
 */
export function legacyPlaybackSecret(): string | undefined {
    return process.env.ANTIPHONY_PLAYBACK_SECRET?.trim() || undefined;
}

/** Minimum length for the legacy `ANTIPHONY_PLAYBACK_SECRET`: 32 characters, as for service tokens. */
const PLAYBACK_SECRET_MIN_LENGTH = 32;

/**
 * Antiphony's own DID — the only `aud` accepted on a signed service-auth token
 * (`specs/service-auth.md`, issue #116).
 *
 * ## Why an identity and not the origin URL
 *
 * An audience naming an address binds the token to wherever traffic happens to
 * point, which is the exact substitution the claim exists to prevent. So the
 * value is a DID even though nothing resolves it.
 *
 * ## Why it is derived, with an override
 *
 * Vox Pop derives their copy of this string from their `ANTIPHONY_API_BASE_URL`
 * host. Deriving ours the same way, from `ANTIPHONY_PUBLIC_BASE_URL`, means the
 * two sides cannot drift apart by editing one config — a hardcoded literal here
 * would agree with them only for as long as someone remembered it existed.
 * `ANTIPHONY_SERVICE_DID` overrides, for the day this service's DID is
 * genuinely not `did:web` of its own hostname.
 *
 * ## It resolves, when a signing key is configured
 *
 * `GET /.well-known/did.json` serves this DID's document once
 * `ANTIPHONY_SERVICE_SIGNING_KEY` and `ANTIPHONY_SERVICE_PUBLIC_KEY` are set
 * and agree (`lib/service-did-document.ts`). Without them the path is a 404
 * and the identifier is agreed by configuration alone, as it was before the
 * document existed. The document is only served when this value is exactly
 * `did:web` of the host the request arrives on (`publicDidWeb()`): an override
 * naming another host or a path would put the document at a URL that DID does
 * not resolve to.
 */
export function serviceDid(): string | undefined {
    const explicit = process.env.ANTIPHONY_SERVICE_DID?.trim();
    if (explicit) return explicit;
    return publicDidWeb();
}

/**
 * The `did:web` DID of the host in `ANTIPHONY_PUBLIC_BASE_URL`, which is the
 * only DID whose document `/.well-known/did.json` on that host can be.
 *
 * did:web writes a port's colon as `%3A`, because a bare `:` separates path
 * segments: `http://localhost:8787` is `did:web:localhost%3A8787`, and
 * `did:web:localhost:8787` would mean the document at `/8787/did.json`. This
 * used to build the DID from `URL.host`, which keeps the raw colon. A default
 * port is dropped by `URL` itself, so a production `https://api.antiphony.dev`
 * was never affected; only a self-hoster with an explicit port was.
 */
export function publicDidWeb(): string | undefined {
    const base = publicBaseUrl();
    if (!base) return undefined;
    try {
        const url = new URL(base);
        return `did:web:${url.port ? `${url.hostname}%3A${url.port}` : url.hostname}`;
    } catch {
        return undefined;
    }
}

/**
 * The P-256 private key behind the DID document (`ANTIPHONY_SERVICE_SIGNING_KEY`,
 * a Worker secret): the hex `P256Keypair` exports, as printed by
 * `npm run generate:service-key`. Optional; without it no document is served.
 *
 * Read lazily, like `publicBaseUrl()`.
 */
export function serviceSigningKey(): string | undefined {
    return process.env.ANTIPHONY_SERVICE_SIGNING_KEY?.trim() || undefined;
}

/**
 * The matching public key (`ANTIPHONY_SERVICE_PUBLIC_KEY`, a public var): the
 * multibase Multikey, `z…`. It is configuration rather than derived at startup
 * so that the document only ever advertises a key an operator chose to publish,
 * and so a wrong secret shows up as a mismatch instead of a silent key change.
 * Optional; without it no document is served.
 *
 * Read lazily, like `publicBaseUrl()`.
 */
export function servicePublicKey(): string | undefined {
    return process.env.ANTIPHONY_SERVICE_PUBLIC_KEY?.trim() || undefined;
}

/**
 * The service's previous public key (`ANTIPHONY_SERVICE_PREVIOUS_PUBLIC_KEY`, a
 * public var), set only while rotating the service key.
 *
 * Playback URLs live for an hour, so a URL signed just before a rotation must
 * keep playing after it. The proxy accepts signatures by this key as well as
 * the current one. It is verification-only and not published in the DID
 * document. Remove it an hour after the rotation.
 *
 * Read lazily, like `publicBaseUrl()`.
 */
function servicePreviousPublicKey(): string | undefined {
    return process.env.ANTIPHONY_SERVICE_PREVIOUS_PUBLIC_KEY?.trim() || undefined;
}

/** The Multikeys a v2 playback signature may be made by: current, then previous. */
export function playbackVerificationKeys(): string[] {
    return [servicePublicKey(), servicePreviousPublicKey()].filter((k): k is string => k !== undefined);
}

/**
 * R2 bucket holding audio blobs and their derived renditions.
 *
 * One bucket, two prefixes — `blobs/{originAppId}/{cid}` for canonical audio and
 * `renditions/{originAppId}/{cid}.{format}` for derived ones. Separate buckets
 * would buy separate lifecycle rules, which is the only real argument for them,
 * and nothing needs that yet: renditions are regenerable but so cheap to keep
 * that expiring them would cost more in cold transcodes than it saves. Splitting
 * later is a prefix move, not a schema change.
 *
 * Only used to build the opaque `r2://{bucket}/{path}` handle `upload` returns;
 * the actual access goes through the Worker's R2 binding, which carries its own
 * authorisation and needs no credential here.
 */
export const R2_BUCKET_NAME = process.env.ANTIPHONY_R2_BUCKET || 'antiphony-r2-bucket';
