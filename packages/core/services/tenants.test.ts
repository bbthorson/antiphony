import { describe, it, expect } from 'vitest';
import { NotFoundError, ValidationError } from 'shared/errors';
import { TenantService, validateWebhookUrl } from './tenants';
import type { TenantDependencies, TenantRecord, UpsertTenantInput } from '../ports/tenant-dependencies';

function inMemoryDeps(): TenantDependencies {
    const store = new Map<string, TenantRecord>();
    return {
        async getTenant(did: string) {
            return store.get(did) ?? null;
        },
        async upsertTenant(input: UpsertTenantInput) {
            const now = new Date();
            const existing = store.get(input.did);
            const displayName =
                input.displayName === undefined
                    ? existing?.displayName
                    : input.displayName === null
                      ? undefined
                      : input.displayName;
            const webhookUrl =
                input.webhookUrl === undefined
                    ? existing?.webhookUrl
                    : input.webhookUrl === null
                      ? undefined
                      : input.webhookUrl;
            const next: TenantRecord = {
                did: input.did,
                ...(displayName !== undefined ? { displayName } : {}),
                ...(webhookUrl !== undefined ? { webhookUrl } : {}),
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
            };
            store.set(input.did, next);
            return next;
        },
    };
}

describe('TenantService', () => {
    it('registers a new tenant and reads it back', async () => {
        const svc = new TenantService(inMemoryDeps());
        const view = await svc.register({
            did: 'did:web:did.voxpop.audio',
            displayName: 'VoxPop',
            webhookUrl: 'https://api.voxpop.audio/webhooks/antiphony',
        });
        expect(view.did).toBe('did:web:did.voxpop.audio');
        expect(view.displayName).toBe('VoxPop');
        expect(view.webhookUrl).toBe('https://api.voxpop.audio/webhooks/antiphony');

        const fetched = await svc.get('did:web:did.voxpop.audio');
        expect(fetched).toEqual(view);
    });

    it('updates fields idempotently and clears fields when passed empty string', async () => {
        const svc = new TenantService(inMemoryDeps());
        await svc.register({
            did: 'did:web:did.voxpop.audio',
            displayName: 'VoxPop',
            webhookUrl: 'https://api.voxpop.audio/hooks',
        });
        const kept = await svc.register({
            did: 'did:web:did.voxpop.audio',
            displayName: 'Vox Pop',
        });
        expect(kept.displayName).toBe('Vox Pop');
        expect(kept.webhookUrl).toBe('https://api.voxpop.audio/hooks');

        const cleared = await svc.register({
            did: 'did:web:did.voxpop.audio',
            webhookUrl: '',
        });
        expect(cleared.webhookUrl).toBeUndefined();
    });

    it('rejects invalid DIDs and non-HTTPS off-loopback webhook URLs', async () => {
        const svc = new TenantService(inMemoryDeps());
        await expect(svc.register({ did: 'not-a-did' })).rejects.toThrow(ValidationError);
        await expect(
            svc.register({ did: 'did:web:did.voxpop.audio', webhookUrl: 'http://example.com/hook' }),
        ).rejects.toThrow(ValidationError);
        expect(validateWebhookUrl('http://localhost:8080/hook')).toBe('http://localhost:8080/hook');
        expect(validateWebhookUrl('http://127.0.0.1:8080/hook')).toBe('http://127.0.0.1:8080/hook');
    });

    it('throws NotFoundError for unregistered DIDs on get()', async () => {
        const svc = new TenantService(inMemoryDeps());
        await expect(svc.get('did:web:unknown.example')).rejects.toThrow(NotFoundError);
        expect(await svc.find('did:web:unknown.example')).toBeNull();
    });
});
