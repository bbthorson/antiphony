import { z } from 'zod';
import { TimestampSchema } from 'shared/types/records';
import type { TenantDependencies, TenantRecord, UpsertTenantInput } from '@antiphony/core/ports/tenant-dependencies';
import type { SqlClient } from '../../../ports/sql-client.js';
import { logger } from '../../../lib/logger.js';

const TenantRecordSchema = z.object({
    did: z.string().min(1),
    displayName: z.string().optional(),
    webhookUrl: z.string().optional(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
});

interface TenantRow {
    did: string;
    display_name: string | null;
    webhook_url: string | null;
    created_at: Date | string;
    updated_at: Date | string;
}

function toRecord(row: TenantRow): TenantRecord {
    const parsed = TenantRecordSchema.safeParse({
        did: row.did,
        ...(row.display_name !== null ? { displayName: row.display_name } : {}),
        ...(row.webhook_url !== null ? { webhookUrl: row.webhook_url } : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    });
    if (!parsed.success) {
        logger.error({ table: 'tenants', did: row.did, issues: parsed.error.issues }, 'corrupt tenants row failed schema validation');
        throw new Error(`[postgres] corrupt tenants row (${row.did})`);
    }
    return parsed.data;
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
