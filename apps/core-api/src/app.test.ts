import { describe, it, expect, vi } from 'vitest';

/**
 * The composition root, stubbed — which is what these suites want and what they
 * were reaching for all along.
 *
 * The trap this avoids: the CORS/CORP assertions below request `/api/v1/audio`,
 * and that route carries `rateLimit(RATE_LIMITS.read)` — middleware that runs
 * BEFORE the handler and asks the rate-limit store. Unmocked, the request would
 * wait on a live store (an HTTPS call to a database host that does not resolve
 * in CI) until vitest times out, which reads as a CORS failure when it is not.
 * Mocking the composition root cuts it off at the seam every binding comes
 * through, which is also how `adapters/inbound/rest/
 * audio.test.ts` does it. These suites assert the HTTP surface — headers, the
 * OpenAPI document, the shape of `/health` — and none of that needs a store.
 */
vi.mock('./composition.js', () => ({
    servicesFor: () => ({
        backend: 'postgres' as const,
        // `/health` hands this to `dataPresence`. Answering `empty` keeps the
        // probe in-process; the assertions below are about the envelope, and
        // lib/data-presence.test.ts owns what the readings mean.
        sql: { query: async () => [{ present: false }] },
        storage: { extractObjectPath: () => null },
        // Under limit on every hit: this is route surface, not rate-limit
        // policy (that is middleware/rate-limit.test.ts).
        rateLimitStore: { hit: async () => 'under' as const },
    }),
}));

process.env.LOG_LEVEL = 'silent';

// Dynamic, so the mock above is registered before app.ts pulls the composition
// root in at module scope.
const { app } = await import('./app.js');
const { configureServiceIdentity } = await import('./lib/testing/service-identity.js');
const { generateServiceKey } = await import('./lib/service-key.js');

// The `parseAllowedOrigins` suite that stood here went with the CORS
// middleware — see the note at the top of app.ts. Its replacement is the
// no-CORS assertion in the security-headers suite below: what actually has to
// hold now is that a cross-origin `<audio>` load still works, and that is a
// Cross-Origin-Resource-Policy guarantee rather than a CORS one.

describe('CORS', () => {
    it('answers a cross-origin request without any CORS headers', async () => {
        const a = app();
        const res = await a.fetch(
            new Request('http://localhost/api/v1/audio?url=nope', {
                headers: { origin: 'https://embed.example.com' },
            }),
        );
        expect(res.headers.get('access-control-allow-origin')).toBeNull();
        expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    });

    it('still permits cross-origin no-cors media loads via CORP', async () => {
        const a = app();
        const res = await a.fetch(new Request('http://localhost/api/v1/audio?url=nope'));
        // This — not CORS — is what lets `<audio src="…/api/v1/audio?url=…">`
        // load from a page on another origin.
        expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    });
});

describe('API surface', () => {
    it('does not serve /openapi.json or removed REST CRUD routes', async () => {
        const a = app();
        expect((await a.fetch(new Request('http://localhost/openapi.json'))).status).toBe(404);
        expect((await a.fetch(new Request('http://localhost/api/v1/posts'))).status).toBe(404);
        expect((await a.fetch(new Request('http://localhost/api/v1/spaces/a/b'))).status).toBe(404);
        expect((await a.fetch(new Request('http://localhost/api/v1/dids'))).status).toBe(404);
    });

    it('serves XRPC describeServer', async () => {
        const a = app();
        const res = await a.fetch(new Request('http://localhost/xrpc/dev.antiphony.server.describeServer'));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.service).toBe('antiphony-core-api');
        expect(body.status).toBe('ok');
    });
});

describe('Security headers', () => {
    it('sends a strict API-tier CSP on JSON responses', async () => {
        const a = app();
        const res = await a.fetch(new Request('http://localhost/health'));
        const csp = res.headers.get('content-security-policy');
        expect(csp).toBeTruthy();
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp).toContain("base-uri 'none'");
        expect(csp).toContain("form-action 'none'");
    });

    it('denies framing and sets the hardening headers', async () => {
        const a = app();
        const res = await a.fetch(new Request('http://localhost/health'));
        expect(res.headers.get('x-frame-options')).toBe('DENY');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('referrer-policy')).toBe('no-referrer');
        // Cross-origin by design: same-origin would break cross-origin no-cors
        // loads (e.g. <audio> against the audio proxy). CORS still gates fetch.
        expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
        expect(res.headers.get('permissions-policy')).toContain('microphone=()');
    });

    it('applies the headers to /api/v1/* routes too', async () => {
        // The middleware is global (`*`), so even an unmatched /api/v1/* path
        // (404) carries the headers — which is exactly what we want to assert:
        // the policy reaches the API surface, not just the root probes.
        const a = app();
        const res = await a.fetch(new Request('http://localhost/api/v1/nonexistent'));
        expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    });
});

describe('GET /health', () => {
    it('returns ok:true with sha and deployedAt fields', async () => {
        const a = app();
        const res = await a.fetch(new Request('http://localhost/health'));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(typeof body.sha).toBe('string');
        // deployedAt is null in dev (esbuild define not applied by tsx)
        expect('deployedAt' in body).toBe(true);
        expect(body.toggles).toEqual({
            stubProcessing: false,
            inlineProcessing: false,
        });
    });

    it('reports spaces unavailable, with the reason, when there is no service identity', async () => {
        const res = await app().fetch(new Request('http://localhost/health'));
        const body = await res.json();
        expect(body.spaces).toEqual({
            status: 'unavailable',
            reason: expect.stringMatching(/ANTIPHONY_SERVICE_SIGNING_KEY is unset/),
        });
    });

    it('reports spaces ready once the service identity is configured, and never shows a key', async () => {
        const identity = await configureServiceIdentity();
        try {
            const res = await app().fetch(new Request('http://localhost/health'));
            const text = await res.text();
            expect(JSON.parse(text).spaces).toEqual({ status: 'ready' });
            expect(text).not.toContain(identity.key.privateKeyHex);
        } finally {
            identity.restore();
        }
    });

    it('reports a key mismatch by setting name, never by value', async () => {
        const identity = await configureServiceIdentity();
        const other = await generateServiceKey();
        process.env.ANTIPHONY_SERVICE_PUBLIC_KEY = other.publicKeyMultibase;
        try {
            const res = await app().fetch(new Request('http://localhost/health'));
            const text = await res.text();
            expect(JSON.parse(text).spaces).toEqual({
                status: 'unavailable',
                reason: expect.stringMatching(/ANTIPHONY_SERVICE_PUBLIC_KEY does not match/),
            });
            expect(text).not.toContain(identity.key.privateKeyHex);
            expect(text).not.toContain(other.publicKeyMultibase);
        } finally {
            identity.restore();
        }
    });
});
