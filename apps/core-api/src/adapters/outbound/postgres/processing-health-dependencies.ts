import { z } from 'zod';
import { PostKindSchema } from 'shared/types/audio';
import { PROCESSING_STAGES, ProcessingStateSchema } from 'shared/types/processing';
import type { ProcessingStageCounts } from 'shared/types/processing-health';
import type {
    ProcessingHealthDependencies,
    ProcessingIssueRow,
    ProcessingIssueRows,
} from '@antiphony/core/ports/processing-health-dependencies';
import type { AudioProcessingDependencies } from '@antiphony/core/ports/audio-processing-dependencies';
import type { SqlClient } from '../../../ports/sql-client.js';
import { logger } from '../../../lib/logger.js';

/**
 * Postgres binding for `ProcessingHealthDependencies`
 * (specs/processing-health.md).
 *
 * ## Why these are scans
 *
 * Stage statuses live inside the `processing` jsonb, so no index answers "which
 * posts have a stage pending". Each statement walks the tenant's rows that have
 * processing at all. That is the same shape as `getStats`, which counts the
 * tenancy in one pass, and at today's volume it is milliseconds. When it is
 * not, the fix is a generated `has_pending` / `has_failed` column with a
 * partial index, not a cache — a cached health read is wrong exactly when it is
 * needed.
 *
 * ## The stage list is a parameter
 *
 * `PROCESSING_STAGES` is passed in rather than spelled in SQL, so a stage added
 * to the set is counted and searched without touching this file.
 *
 * `getPostById` and `patchProcessingState` are the processing worker's own
 * bindings, passed in: a redrive must write the state exactly as the worker
 * does, including its race handling with deletion.
 */

interface CountRow {
    stage: string;
    status: string | null;
    n: string | number | bigint;
}

interface IssueRowRaw {
    id: string;
    kind: string;
    created_at: Date | string;
    processing: unknown;
    lease_until: Date | string | null;
    total: string | number | bigint;
}

const IssueRowSchema = z.object({
    id: z.string(),
    kind: PostKindSchema,
    created_at: z.coerce.date(),
    processing: ProcessingStateSchema,
    lease_until: z.coerce.date().nullable(),
});

function emptyCounts(): ProcessingStageCounts {
    const zero = () => ({ pending: 0, ready: 0, failed: 0, skipped: 0 });
    return { transcribe: zero(), denoise: zero(), trim: zero(), waveform: zero(), assess: zero() };
}

/** Rows to issues, skipping (and logging) any whose stored state does not parse. */
function toIssueRows(rows: IssueRowRaw[]): ProcessingIssueRows {
    const items: ProcessingIssueRow[] = [];
    for (const raw of rows) {
        const parsed = IssueRowSchema.safeParse(raw);
        if (!parsed.success) {
            logger.error(
                { postId: raw.id, issues: parsed.error.issues },
                '[postgres] processing-health row failed validation; skipping',
            );
            continue;
        }
        const { id, kind, created_at, processing, lease_until } = parsed.data;
        items.push({ id, kind, createdAt: created_at, processing, leaseUntil: lease_until });
    }
    // `count(*) over ()` repeats the full count on every row; no rows means none matched.
    const count = rows.length > 0 ? Number(rows[0]!.total) : 0;
    return { count, items };
}

/**
 * The shared select for both lists: one tenant's posts with processing, where
 * any stage named in `$2` has the status in `$3`. Further conditions follow.
 */
const ISSUE_SELECT = `
    select id, kind, created_at, processing, lease_until, count(*) over () as total
      from posts
     where origin_app_id = $1
       and processing is not null
       and exists (
           select 1 from jsonb_each_text(processing) e
            where e.key = any($2::text[]) and e.value = $3
       )`;

export function postgresProcessingHealthDependencies(
    sql: SqlClient,
    processing: Pick<AudioProcessingDependencies, 'getPostById' | 'patchProcessingState' | 'now'>,
): ProcessingHealthDependencies {
    return {
        async countStageStatuses(originAppId, since) {
            const rows = await sql.query<CountRow>(
                `
                select s.stage, p.processing ->> s.stage as status, count(*) as n
                  from posts p
                 cross join unnest($3::text[]) as s(stage)
                 where p.origin_app_id = $1
                   and p.created_at >= $2::timestamptz
                   and p.processing ->> s.stage is not null
                 group by 1, 2
                `,
                [originAppId, since, [...PROCESSING_STAGES]],
            );
            const counts = emptyCounts();
            for (const row of rows) {
                const stage = PROCESSING_STAGES.find((s) => s === row.stage);
                const status = row.status;
                if (!stage) continue;
                if (status === 'pending' || status === 'ready' || status === 'failed' || status === 'skipped') {
                    counts[stage][status] = Number(row.n);
                }
            }
            return counts;
        },

        async listStuck(originAppId, { unchangedBefore, now, limit }) {
            const rows = await sql.query<IssueRowRaw>(
                `${ISSUE_SELECT}
                   and (processing ->> 'updatedAt')::timestamptz < $4::timestamptz
                   and (lease_until is null or lease_until <= $5::timestamptz)
                 order by (processing ->> 'updatedAt')::timestamptz desc
                 limit $6
                `,
                [originAppId, [...PROCESSING_STAGES], 'pending', unchangedBefore, now, limit],
            );
            return toIssueRows(rows);
        },

        async listFailed(originAppId, { since, limit }) {
            const rows = await sql.query<IssueRowRaw>(
                `${ISSUE_SELECT}
                   and created_at >= $4::timestamptz
                 order by (processing ->> 'updatedAt')::timestamptz desc
                 limit $5
                `,
                [originAppId, [...PROCESSING_STAGES], 'failed', since, limit],
            );
            return toIssueRows(rows);
        },

        getPostById: (originAppId, postId) => processing.getPostById(originAppId, postId),
        patchProcessingState: (originAppId, postId, patch) =>
            processing.patchProcessingState(originAppId, postId, patch),
        now: () => processing.now(),
    };
}
