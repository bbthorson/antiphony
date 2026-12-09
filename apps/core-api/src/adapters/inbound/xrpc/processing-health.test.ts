import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ServiceError } from 'shared/errors';
import type { ProcessingHealth } from 'shared/types/processing-health';
import { NO_PROCESSING_REQUESTED } from '@antiphony/core/services/processing-health';

const zero = { pending: 0, ready: 0, failed: 0, skipped: 0 };
const HEALTH: ProcessingHealth = {
    asOf: '2026-11-11T12:00:00.000Z',
    windowStart: '2026-11-04T12:00:00.000Z',
    stages: { transcribe: zero, denoise: { ...zero, failed: 1 }, trim: zero, waveform: zero, assess: zero },
    stuck: { count: 0, items: [] },
    failed: { count: 0, items: [] },
    stuckAfterMinutes: 30,
};

const processingHealthService = { getHealth: vi.fn(), redrive: vi.fn() };
const dispatchProcessing = vi.fn(async () => undefined);

vi.mock('../../../composition.js', () => ({
    servicesFor: () => ({
        processingHealthService,
        rateLimitStore: { hit: async () => 'under' as const },
    }),
}));

vi.mock('../../../lib/audio-processing.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../lib/audio-processing.js')>()),
    dispatchProcessing,
}));

const TENANT_DID = 'did:web:test-app.example';
process.env.LOG_LEVEL = 'silent';

const { app } = await import('../../../app.js');
const { seedTestTenant, testAuthHeader } = await import('../../../lib/testing/test-auth.js');
await seedTestTenant(TENANT_DID);

const HEALTH_PATH = '/xrpc/dev.antiphony.tenant.getProcessingHealth';
const REDRIVE_PATH = '/xrpc/dev.antiphony.tenant.redriveProcessing';

const redrive = async (body: unknown, headers?: Record<string, string>) =>
    app().request(REDRIVE_PATH, {
        method: 'POST',
        headers: headers ?? {
            'content-type': 'application/json',
            authorization: await testAuthHeader(TENANT_DID, 'POST', REDRIVE_PATH),
        },
        body: JSON.stringify(body),
    });

beforeEach(() => {
    processingHealthService.getHealth.mockReset().mockResolvedValue(HEALTH);
    processingHealthService.redrive.mockReset();
    dispatchProcessing.mockClear();
});

describe('dev.antiphony.tenant.getProcessingHealth', () => {
    it('needs a service JWT', async () => {
        const res = await app().request(HEALTH_PATH);
        expect(res.status).toBe(401);
        expect(processingHealthService.getHealth).not.toHaveBeenCalled();
    });

    it('answers the bare body for the tenant the token names, ignoring query parameters', async () => {
        const res = await app().request(`${HEALTH_PATH}?originAppId=another-app`, {
            headers: { authorization: await testAuthHeader(TENANT_DID, 'GET', HEALTH_PATH) },
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(HEALTH);
        expect(processingHealthService.getHealth).toHaveBeenCalledWith(TENANT_DID);
    });
});

describe('dev.antiphony.tenant.redriveProcessing', () => {
    it('needs a service JWT', async () => {
        const res = await redrive({ id: 'p1' }, { 'content-type': 'application/json' });
        expect(res.status).toBe(401);
        expect(processingHealthService.redrive).not.toHaveBeenCalled();
    });

    it('dispatches when the service says a stage is pending', async () => {
        processingHealthService.redrive.mockResolvedValue({ dispatch: true, stages: { denoise: 'pending' } });
        const res = await redrive({ id: 'p1', retryFailed: true });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ dispatched: true, stages: { denoise: 'pending' } });
        expect(processingHealthService.redrive).toHaveBeenCalledWith(TENANT_DID, 'p1', { retryFailed: true });
        expect(dispatchProcessing).toHaveBeenCalledWith(TENANT_DID, 'p1', undefined);
    });

    it('queues nothing when nothing is pending', async () => {
        processingHealthService.redrive.mockResolvedValue({ dispatch: false, stages: { denoise: 'failed' } });
        const res = await redrive({ id: 'p1' });

        expect(await res.json()).toEqual({ dispatched: false, stages: { denoise: 'failed' } });
        expect(dispatchProcessing).not.toHaveBeenCalled();
    });

    it('refuses a body without an id, in the XRPC dialect', async () => {
        const res = await redrive({ retryFailed: true });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'InvalidRequest' });
        expect(processingHealthService.redrive).not.toHaveBeenCalled();
    });

    it('names a post that never requested processing', async () => {
        processingHealthService.redrive.mockRejectedValue(
            new ServiceError('The post never requested processing', 400, undefined, NO_PROCESSING_REQUESTED),
        );
        const res = await redrive({ id: 'p1' });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'NoProcessingRequested' });
    });
});
