import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Logger } from '@antiphony/core/ports/logger';
import type { TenantDependencies } from '@antiphony/core/ports/tenant-dependencies';
import { WEBHOOK_SIGNATURE_HEADER } from 'shared/types/webhooks';
import { generateServiceKey } from '../../../lib/service-key.js';
import { webhookNotifier } from './notifier.js';

const TENANT_DID = 'did:web:did.voxpop.audio';
const WEBHOOK_URL = 'https://bff.voxpop.audio/hooks';

function makeLogger(): Logger {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function makeTenantDeps(webhookUrl?: string): Pick<TenantDependencies, 'getTenant'> {
    return {
        getTenant: async (did) =>
            did === TENANT_DID && webhookUrl
                ? { did, webhookUrl, createdAt: new Date(), updatedAt: new Date() }
                : null,
    };
}

const SAMPLE_EVENT = {
    originAppId: TENANT_DID,
    postId: 'p1',
    uri: `at://${TENANT_DID}/dev.antiphony.audio.post/p1`,
    stage: 'transcribe' as const,
    status: 'ready' as const,
    occurredAt: '2026-11-15T12:00:00.000Z',
};

describe('webhookNotifier', () => {
    const savedKey = process.env.ANTIPHONY_SERVICE_SIGNING_KEY;
    const savedBase = process.env.ANTIPHONY_PUBLIC_BASE_URL;

    beforeEach(async () => {
        const key = await generateServiceKey();
        process.env.ANTIPHONY_SERVICE_SIGNING_KEY = key.privateKeyHex;
        process.env.ANTIPHONY_PUBLIC_BASE_URL = 'https://api.antiphony.dev';
    });

    afterEach(() => {
        if (savedKey === undefined) delete process.env.ANTIPHONY_SERVICE_SIGNING_KEY;
        else process.env.ANTIPHONY_SERVICE_SIGNING_KEY = savedKey;
        if (savedBase === undefined) delete process.env.ANTIPHONY_PUBLIC_BASE_URL;
        else process.env.ANTIPHONY_PUBLIC_BASE_URL = savedBase;
    });

    it('no-ops when the tenant has no webhookUrl registered', async () => {
        const fetchMock = vi.fn();
        const notifier = webhookNotifier(makeLogger(), makeTenantDeps(undefined), fetchMock as unknown as typeof fetch);
        await notifier.notify(SAMPLE_EVENT);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses to send unsigned webhooks when ANTIPHONY_SERVICE_SIGNING_KEY is unset', async () => {
        delete process.env.ANTIPHONY_SERVICE_SIGNING_KEY;
        const log = makeLogger();
        const fetchMock = vi.fn();
        const notifier = webhookNotifier(log, makeTenantDeps(WEBHOOK_URL), fetchMock as unknown as typeof fetch);
        await notifier.notify(SAMPLE_EVENT);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(log.error).toHaveBeenCalled();
    });

    it('retries transient 5xx up to 3 attempts and stops immediately on 4xx', async () => {
        const fetch500 = vi.fn().mockResolvedValue(new Response('err', { status: 500 }));
        const sleep = vi.fn().mockResolvedValue(undefined);
        const notifier500 = webhookNotifier(
            makeLogger(),
            makeTenantDeps(WEBHOOK_URL),
            fetch500 as unknown as typeof fetch,
            sleep,
        );
        await notifier500.notify(SAMPLE_EVENT);
        expect(fetch500).toHaveBeenCalledTimes(3);
        expect(sleep).toHaveBeenCalledTimes(2);

        const fetch400 = vi.fn().mockResolvedValue(new Response('bad', { status: 400 }));
        const notifier400 = webhookNotifier(
            makeLogger(),
            makeTenantDeps(WEBHOOK_URL),
            fetch400 as unknown as typeof fetch,
            async () => {},
        );
        await notifier400.notify(SAMPLE_EVENT);
        expect(fetch400).toHaveBeenCalledTimes(1);
    });

    it('sends es256= signature header and redirect: manual', async () => {
        const fetchOk = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
        const notifier = webhookNotifier(
            makeLogger(),
            makeTenantDeps(WEBHOOK_URL),
            fetchOk as unknown as typeof fetch,
            async () => {},
        );
        await notifier.notify(SAMPLE_EVENT);
        expect(fetchOk).toHaveBeenCalledTimes(1);
        const [, init] = fetchOk.mock.calls[0] as [string, RequestInit];
        expect(init.redirect).toBe('manual');
        expect((init.headers as Record<string, string>)[WEBHOOK_SIGNATURE_HEADER]).toMatch(/^es256=[A-Za-z0-9_-]+$/);
    });
});
