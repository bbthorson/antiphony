import { Hono } from 'hono';
import { renditionHealth } from './adapters/outbound/rendition/http.js';
import { SERVICE_INFO } from './lib/service-info.js';
import { requestId } from './middleware/request-id.js';
import { securityHeaders } from './middleware/security-headers.js';
import { errorHandler } from './middleware/error-handler.js';
import { audioRoute } from './adapters/inbound/rest/audio.js';
import { systemProcessAudioRoute } from './adapters/inbound/rest/system-process-audio.js';
import { xrpcRoute } from './adapters/inbound/xrpc/index.js';
import { servicesFor } from './composition.js';
import { serviceDidDocument } from './lib/service-did-document.js';
import { spacesReadiness } from './lib/spaces-readiness.js';
import { cachedDataPresence, type R2ListLike } from './lib/data-presence.js';

/**
 * ## No CORS middleware — deliberately
 *
 * Antiphony is headless: every authenticated caller is an application signing
 * AT Protocol inter-service JWTs with its `#atproto` key, which can never
 * reach a browser bundle. Integrations therefore call their own origin and a
 * server-side hop forwards to core-api (see `apps/reference/server/dev-bff.ts`
 * for the reference shape). A server-to-server caller is not subject to the
 * same-origin policy at all, so CORS gates nothing on that path.
 *
 * The one surface a browser does touch directly is the anonymous audio proxy,
 * `GET /api/v1/audio`, via `<audio src=…>`. That is a **no-cors media load**:
 * it is governed by `Cross-Origin-Resource-Policy` (set to `cross-origin` in
 * middleware/security-headers.ts, and load-bearing), not by CORS. Removing the
 * CORS middleware does not affect it.
 *
 * The remaining case CORS would cover — a browser `fetch()` of that proxy —
 * is not offered. The route streams the bytes itself, so a script on another
 * origin can load the audio into an element but can't read it.
 * (`/.well-known/did.json` is the one exception, below.)
 */

/**
 * Construct the Hono app with all middleware and routes wired.
 *
 * Exported as a factory (not a module-level `new Hono()`) so tests can
 * build a fresh app per test, and so `src/worker.ts` stays dedicated to
 * the Workers entry points.
 *
 * ## Middleware order matters
 *
 *   1. request-id — sets `c.var.requestId`; must run before anything that
 *      reads it (error-handler, rate-limit, handlers).
 *   2. security-headers — global API-tier hardening (strict CSP, frame-deny,
 *      Cross-Origin-Resource-Policy); see middleware/security-headers.ts.
 *      Applied to every response, errors included.
 *   3. infra routes — `/`, `/health`, `/.well-known/did.json`. No auth, so
 *      probes and uptime checks reach them.
 *   4. routes — `/xrpc/*` (the canonical XRPC API), `GET /api/v1/audio` (the
 *      media playback proxy), and `POST /api/v1/system/process-audio` (internal
 *      manual re-drive).
 *   5. error-handler — installed via `app.onError` so it catches throws
 *      from handlers AND from middleware (rate-limit, request-id).
 */

export function app(): Hono {
    const a = new Hono();

    // 1. Request ID — before everything so downstream middleware and
    //    the error handler can bind it to log lines.
    a.use('*', requestId());

    // 2. Security headers — strict API-tier CSP + hardening on every response.
    a.use('*', securityHeaders());

    // 3. Health + service identity. No rate limit (probes hit these).
    a.get('/', (c) =>
        c.json({
            service: 'antiphony-core-api',
            version: SERVICE_INFO.version,
            status: 'ok',
            requestId: c.get('requestId'),
        }),
    );
    a.get('/health', async (c) => {
        const bindings = c.env as Record<string, unknown> | undefined;
        const services = servicesFor(bindings);
        return c.json({
            ok: true,
            sha: process.env.COMMIT_SHA ?? 'dev',
            deployedAt: process.env.BUILD_TIME ?? null,
            backend: services.backend,
            ...(await cachedDataPresence({
                sql: services.sql,
                bucket: bindings?.BLOBS as R2ListLike | undefined,
            })),
            // Whether this deployment can hold spaces, with the reason when it
            // can't. A missing service key once left spaces unavailable with
            // nothing reporting it (specs/playback-signing-with-service-did.md).
            spaces: await spacesReadiness(),
            // Which transcode backend serves renditions, trim, waveform and
            // RNNoise denoise: the container, the URL fallback, or none.
            rendition: renditionHealth(),
            toggles: {
                stubProcessing: process.env.ANTIPHONY_PROCESSING_STUB === 'true',
                inlineProcessing: process.env.ANTIPHONY_PROCESSING_INLINE === 'true',
            },
        });
    });

    // Antiphony's own DID document. `serviceDidDocument()` is null unless a
    // signing key is set and consistent, and then this is the unmatched-route
    // 404. Sets CORS `*` so browser-based DID resolvers can fetch it.
    a.get('/.well-known/did.json', async (c) => {
        const doc = await serviceDidDocument();
        if (!doc) return c.notFound();
        c.header('cache-control', 'public, max-age=300');
        c.header('access-control-allow-origin', '*');
        return c.json(doc);
    });

    // 4. API routes.
    //
    // Media playback proxy for `<audio src="…">` — capability-based streaming
    // endpoint (anonymous for public audio, signed URL for spaced audio).
    a.route('/api/v1/audio', audioRoute);
    // Manual re-drive of one post's processing — internal `SYSTEM_AUTH_TOKEN` route.
    a.route('/api/v1/system/process-audio', systemProcessAudioRoute);

    // Canonical XRPC API surface (`lexicons/dev/antiphony/*`). Carries its own
    // `onError` handler for the AT Protocol `{ error, message }` dialect.
    a.route('/xrpc', xrpcRoute());

    // 5. Error handler — last, via `onError` so it catches throws from
    //    any non-XRPC middleware or handler above.
    a.onError(errorHandler);

    return a;
}
