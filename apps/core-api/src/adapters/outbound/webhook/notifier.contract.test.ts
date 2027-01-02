import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Logger } from '@antiphony/core/ports/logger';
import type { TenantDependencies } from '@antiphony/core/ports/tenant-dependencies';
import {
    WEBHOOK_EVENT_ID_HEADER,
    WEBHOOK_ISSUER_HEADER,
    WEBHOOK_SIGNATURE_HEADER,
    WEBHOOK_TIMESTAMP_HEADER,
    WebhookEventSchema,
} from 'shared/types/webhooks';
import { receiveWebhook, verifyWebhookSignature } from 'shared/utils';
import { generateServiceKey } from '../../../lib/service-key.js';
import { webhookNotifier } from './notifier.js';

const silentLogger: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
};

const TENANT_DID = 'did:web:did.voxpop.audio';
const WEBHOOK_URL = 'https://bff.voxpop.audio/hooks/antiphony';

describe('webhookNotifier ↔ @phonicfactory/antiphony-shared ES256 contract', () => {
    const savedKey = process.env.ANTIPHONY_SERVICE_SIGNING_KEY;
    const savedBase = process.env.ANTIPHONY_PUBLIC_BASE_URL;
    let publicKeyMultibase: string;

    beforeEach(async () => {
        const key = await generateServiceKey();
        process.env.ANTIPHONY_SERVICE_SIGNING_KEY = key.privateKeyHex;
        process.env.ANTIPHONY_PUBLIC_BASE_URL = 'https://api.antiphony.dev';
        publicKeyMultibase = key.publicKeyMultibase;
    });

    afterEach(() => {
        if (savedKey === undefined) delete process.env.ANTIPHONY_SERVICE_SIGNING_KEY;
        else process.env.ANTIPHONY_SERVICE_SIGNING_KEY = savedKey;
        if (savedBase === undefined) delete process.env.ANTIPHONY_PUBLIC_BASE_URL;
        else process.env.ANTIPHONY_PUBLIC_BASE_URL = savedBase;
    });

    it('signs all event types with Antiphony P-256 key so @phonicfactory/antiphony-shared verifyWebhookSignature verifies them', async () => {
        const deliveries: { url: string; headers: Record<string, string>; body: string }[] = [];
        const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
            deliveries.push({
                url: String(url),
                headers: (init?.headers ?? {}) as Record<string, string>,
                body: String(init?.body ?? ''),
            });
            return new Response(null, { status: 204 });
        }) as unknown as typeof fetch;

        const tenantDeps: Pick<TenantDependencies, 'getTenant'> = {
            getTenant: async (did) =>
                did === TENANT_DID
                    ? { did, webhookUrl: WEBHOOK_URL, createdAt: new Date(), updatedAt: new Date() }
                    : null,
        };

        const notifier = webhookNotifier(silentLogger, tenantDeps, fetchMock, async () => {});
        const now = '2026-11-15T12:00:00.000Z';

        await notifier.notify({
            originAppId: TENANT_DID,
            postId: 'p1',
            uri: `at://${TENANT_DID}/dev.antiphony.audio.post/p1`,
            stage: 'transcribe',
            status: 'ready',
            occurredAt: now,
        });
        await notifier.notifyDeleted({
            originAppId: TENANT_DID,
            postId: 'p1',
            uri: `at://${TENANT_DID}/dev.antiphony.audio.post/p1`,
            kind: 'prompt',
            occurredAt: now,
        });
        await notifier.notifyRemote({
            type: 'remote.gone',
            originAppId: TENANT_DID,
            uri: 'at://did:plc:user1234567890abcdefghij/dev.antiphony.audio.post/r1',
            occurredAt: now,
        });

        expect(deliveries).toHaveLength(3);
        for (const d of deliveries) {
            expect(d.url).toBe(WEBHOOK_URL);
            expect(d.headers[WEBHOOK_ISSUER_HEADER]).toBe('did:web:api.antiphony.dev');
            expect(d.headers[WEBHOOK_TIMESTAMP_HEADER]).toBe(now);
            expect(d.headers[WEBHOOK_EVENT_ID_HEADER]).toBeTruthy();

            const valid = await verifyWebhookSignature({
                publicKey: publicKeyMultibase,
                rawBody: d.body,
                signatureHeader: d.headers[WEBHOOK_SIGNATURE_HEADER],
            });
            expect(valid).toBe(true);
            expect(() => WebhookEventSchema.parse(JSON.parse(d.body))).not.toThrow();

            // And the one-call receiver accepts exactly what the sender sent.
            const did = 'did:web:api.antiphony.dev';
            const received = await receiveWebhook({
                rawBody: d.body,
                headers: new Headers(d.headers),
                appDid: TENANT_DID,
                antiphonyDid: did,
                fetch: async () =>
                    Response.json({ id: did, verificationMethod: [{ id: `${did}#atproto`, publicKeyMultibase }] }),
                now: () => Date.parse(now),
            });
            expect(received).toEqual({ kind: 'event', status: 204, event: JSON.parse(d.body) });
        }
    });
});
