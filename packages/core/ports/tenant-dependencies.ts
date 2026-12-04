/**
 * Persistence port for registered applications (tenants), keyed by their
 * AT Protocol DID (`did:web:...` or `did:plc:...`).
 */

export interface TenantRecord {
    did: string;
    displayName?: string;
    webhookUrl?: string;
    createdAt: Date;
    updatedAt: Date;
}

export interface UpsertTenantInput {
    did: string;
    /** Undefined leaves existing value unchanged on update; null clears it. */
    displayName?: string | null;
    /** Undefined leaves existing value unchanged on update; null clears it. */
    webhookUrl?: string | null;
}

export interface TenantDependencies {
    getTenant(did: string): Promise<TenantRecord | null>;
    upsertTenant(input: UpsertTenantInput): Promise<TenantRecord>;
}
