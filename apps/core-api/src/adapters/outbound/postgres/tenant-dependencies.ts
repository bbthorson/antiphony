import type { TenantDependencies, TenantRecord, UpsertTenantInput } from '@antiphony/core/ports/tenant-dependencies';
import type { SqlClient } from '../../../ports/sql-client.js';

interface TenantRow {
    did: string;
    display_name: string | null;
    webhook_url: string | null;
    created_at: Date | string;
    updated_at: Date | string;
}

function toRecord(row: TenantRow): TenantRecord {
    return {
        did: row.did,
        ...(row.display_name !== null ? { displayName: row.display_name } : {}),
        ...(row.webhook_url !== null ? { webhookUrl: row.webhook_url } : {}),
        createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
        updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
    };
}

export function postgresTenantDependencies(sql: SqlClient): TenantDependencies {
    return {
        async getTenant(did: string): Promise<TenantRecord | null> {
            const [row] = await sql.query<TenantRow>(
                `SELECT did, display_name, webhook_url, created_at, updated_at
                   FROM tenants
                  WHERE did = $1`,
                [did],
            );
            return row ? toRecord(row) : null;
        },

        async upsertTenant(input: UpsertTenantInput): Promise<TenantRecord> {
            const hasDisplayName = input.displayName !== undefined;
            const hasWebhookUrl = input.webhookUrl !== undefined;
            const [row] = await sql.query<TenantRow>(
                `INSERT INTO tenants (did, display_name, webhook_url, created_at, updated_at)
                 VALUES ($1, $2, $3, now(), now())
                 ON CONFLICT (did) DO UPDATE
                    SET display_name = CASE WHEN $4::boolean THEN EXCLUDED.display_name ELSE tenants.display_name END,
                        webhook_url  = CASE WHEN $5::boolean THEN EXCLUDED.webhook_url  ELSE tenants.webhook_url  END,
                        updated_at   = now()
                 RETURNING did, display_name, webhook_url, created_at, updated_at`,
                [
                    input.did,
                    input.displayName ?? null,
                    input.webhookUrl ?? null,
                    hasDisplayName,
                    hasWebhookUrl,
                ],
            );
            return toRecord(row);
        },
    };
}
