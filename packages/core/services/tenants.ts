import { isValidDid } from '@atproto/syntax';
import { NotFoundError, ValidationError } from 'shared/errors';
import type { TenantView } from 'shared/types/tenants';
import type { TenantDependencies, TenantRecord } from '../ports/tenant-dependencies';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Validate a webhook target URL: HTTPS required, except loopback hosts
 * (`localhost`, `127.0.0.1`, `::1`) which allow plaintext HTTP for local dev.
 */
export function validateWebhookUrl(raw: string): string {
    const trimmed = raw.trim();
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ValidationError('webhookUrl must be a valid URL');
    }
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (!isHttps && !isLoopbackHttp) {
        throw new ValidationError('webhookUrl must use https:// (or http:// on localhost/loopback)');
    }
    return trimmed;
}

/**
 * TenantService — manages ATProto-native application registrations, keyed by
 * the application's DID (`iss` of its verified ATProto service-auth JWT).
 */
export class TenantService {
    constructor(private readonly deps: TenantDependencies) {}

    async register(input: {
        did: string;
        displayName?: string;
        webhookUrl?: string;
    }): Promise<TenantView> {
        if (!isValidDid(input.did)) {
            throw new ValidationError(`Not a valid DID: ${input.did}`);
        }

        let displayName: string | null | undefined;
        if (input.displayName !== undefined) {
            const trimmed = input.displayName.trim();
            if (trimmed.length > 120) {
                throw new ValidationError('displayName must be 120 characters or fewer');
            }
            displayName = trimmed.length > 0 ? trimmed : null;
        }

        let webhookUrl: string | null | undefined;
        if (input.webhookUrl !== undefined) {
            const trimmed = input.webhookUrl.trim();
            if (trimmed.length > 2048) {
                throw new ValidationError('webhookUrl must be 2048 characters or fewer');
            }
            webhookUrl = trimmed.length > 0 ? validateWebhookUrl(trimmed) : null;
        }

        const record = await this.deps.upsertTenant({
            did: input.did,
            ...(displayName !== undefined ? { displayName } : {}),
            ...(webhookUrl !== undefined ? { webhookUrl } : {}),
        });
        return toView(record);
    }

    async get(did: string): Promise<TenantView> {
        const record = await this.deps.getTenant(did);
        if (!record) throw new NotFoundError('Tenant not registered');
        return toView(record);
    }

    async find(did: string): Promise<TenantView | null> {
        const record = await this.deps.getTenant(did);
        return record ? toView(record) : null;
    }
}

function toView(record: TenantRecord): TenantView {
    return {
        did: record.did,
        ...(record.displayName !== undefined ? { displayName: record.displayName } : {}),
        ...(record.webhookUrl !== undefined ? { webhookUrl: record.webhookUrl } : {}),
        createdAt: record.createdAt.toISOString(),
        updatedAt: record.updatedAt.toISOString(),
    };
}
