import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Connect, Plugin } from 'vite';
import {
    createServiceAuthSigner,
    importPrivateKeyPkcs8,
    type ServiceAuthSigner,
} from '@phonicfactory/antiphony-client/service-auth';

/**
 * The reference app's **dev BFF** — a Vite middleware that stands in for the
 * backend-for-frontend a real integration would deploy.
 *
 * ## Why this exists
 *
 * Antiphony authenticates **applications** with short-lived ES256 AT Protocol
 * inter-service JWTs signed by the app's `#atproto` key (`iss` = app DID,
 * `aud` = core-api's service DID, `lxm` = XRPC method NSID). That private key
 * can act as any user in the app's tenancy and must never reach a browser
 * bundle.
 *
 * The browser therefore talks to `/xrpc/*` (and `/api/v1/audio` for playback)
 * on its **own** origin, and this server-side hop signs each XRPC call and
 * asserts which user is acting:
 *
 *     Authorization: Bearer <ES256 JWT>          ← signed per request for lxm
 *     X-Antiphony-Acting-Actor: <your user id>   ← who the BFF says is acting
 *
 * Env is read WITHOUT a `VITE_` prefix on purpose: Vite only inlines
 * `VITE_`-prefixed vars into the client bundle, so the signing key stays
 * server-side by construction rather than by discipline.
 */

const coreApiUrl = (): string => process.env.ANTIPHONY_CORE_API_URL ?? 'http://localhost:8090';
const appDid = (): string | undefined => process.env.ANTIPHONY_APP_DID?.trim() || undefined;
const appPrivateKey = (): string | undefined => process.env.ANTIPHONY_APP_PRIVATE_KEY?.trim() || undefined;
const serviceDid = (): string => {
    const explicit = process.env.ANTIPHONY_SERVICE_DID?.trim();
    if (explicit) return explicit;
    return `did:web:${new URL(coreApiUrl()).hostname}`;
};

let cachedKeySource: string | undefined;
let cachedSigner: Promise<ServiceAuthSigner> | undefined;

function getSigner(): Promise<ServiceAuthSigner> | null {
    const iss = appDid();
    const keyPem = appPrivateKey();
    if (!iss || !keyPem) return null;

    const aud = serviceDid();
    const cacheKey = `${iss}|${aud}|${keyPem}`;
    if (cachedKeySource !== cacheKey || !cachedSigner) {
        cachedKeySource = cacheKey;
        cachedSigner = importPrivateKeyPkcs8(keyPem).then((privateKey) =>
            createServiceAuthSigner({ iss, aud, privateKey }),
        );
    }
    return cachedSigner;
}

/**
 * Stand-in for a real BFF's session lookup.
 *
 * A production BFF resolves this from the request's own session — it is the
 * app's internal user id, opaque to Antiphony, which stamps it on the post as
 * `authorId`. The reference app has no accounts, so it asserts one fixed
 * developer identity and every post round-trips as the same author.
 */
function resolveActingActor(_req: IncomingMessage): string {
    return process.env.ANTIPHONY_ACTING_ACTOR ?? 'reference-user';
}

const STRIPPED = new Set([
    'host',
    'connection',
    'authorization',
    'content-length',
]);

async function forwardedHeaders(req: IncomingMessage, lxm: string | null): Promise<Headers> {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
        if (STRIPPED.has(key) || value === undefined) continue;
        headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }
    if (lxm) {
        const signerPromise = getSigner();
        if (signerPromise) {
            const signer = await signerPromise;
            const jwt = await signer({ kind: 'xrpc', lxm });
            headers.set('authorization', `Bearer ${jwt}`);
        }
        headers.set('x-antiphony-acting-actor', resolveActingActor(req));
    }
    return headers;
}

function lxmFromUrl(url: string): string | null {
    const pathname = url.split('?')[0];
    if (!pathname.startsWith('/xrpc/')) return null;
    return pathname.slice('/xrpc/'.length) || null;
}

async function proxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/';
    const lxm = lxmFromUrl(url);

    if (lxm && (!appDid() || !appPrivateKey())) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(
            JSON.stringify({
                error: 'Misconfigured',
                message:
                    'ANTIPHONY_APP_DID and ANTIPHONY_APP_PRIVATE_KEY must be set in ' +
                    'apps/reference/.env.local to sign XRPC service-auth JWTs.',
            }),
        );
        return;
    }

    const base = coreApiUrl();
    const target = new URL(url, base);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';

    let upstream: Response;
    try {
        upstream = await fetch(target, {
            method: req.method,
            headers: await forwardedHeaders(req, lxm),
            body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
            duplex: 'half',
            redirect: 'manual',
        } as RequestInit);
    } catch (err) {
        res.statusCode = 502;
        res.setHeader('content-type', 'application/json');
        res.end(
            JSON.stringify({
                error: 'UpstreamUnreachable',
                message: `Cannot reach core-api at ${base}: ${(err as Error).message}`,
            }),
        );
        return;
    }

    res.statusCode = upstream.status;
    upstream.headers.forEach((value, key) => {
        if (key === 'content-encoding' || key === 'content-length' || key === 'transfer-encoding') return;
        res.setHeader(key, value);
    });
    res.end(upstream.body ? Buffer.from(await upstream.arrayBuffer()) : undefined);
}

const middleware: Connect.NextHandleFunction = (req, res, next) => {
    const url = req.url ?? '';
    if (!url.startsWith('/xrpc/') && !url.startsWith('/api/v1/audio')) return next();
    void proxy(req, res);
};

/**
 * Mount the dev BFF on both the dev server and the preview server, so
 * `npm run dev` and `npm run preview` behave identically.
 */
export function devBff(): Plugin {
    return {
        name: 'antiphony-reference-dev-bff',
        configureServer(server) {
            server.middlewares.use(middleware);
        },
        configurePreviewServer(server) {
            server.middlewares.use(middleware);
        },
    };
}
