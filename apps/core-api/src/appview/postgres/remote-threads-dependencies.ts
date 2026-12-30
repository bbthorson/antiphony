import type { RemotePostRow } from '@antiphony/core/ports/remote-posts-dependencies';
import type { RemoteThreadDependencies } from '@antiphony/core/appview/ports/remote-threads-dependencies';
import type { SqlClient } from '../../ports/sql-client.js';
import {
    REMOTE_POST_COLS,
    toRemotePostRow,
    type RemoteRow,
} from '../../adapters/outbound/postgres/remote-posts-dependencies.js';

/**
 * Layer 2 Postgres `RemoteThreadDependencies` over `remote_posts`
 * (using the generated `reply_root_uri` column from migration 0006).
 */
export function postgresRemoteThreadDependencies(
    sql: SqlClient,
    getRemotePost: (originAppId: string, uri: string) => Promise<RemotePostRow | null>,
): RemoteThreadDependencies {
    return {
        getRemotePost,

        async listThread(originAppId, rootUri, { limit, cursor, space }) {
            // Oldest first, keyed on (created_at, uri). The cursor is the last
            // URI of the previous page; one that isn't this tenant's starts from
            // the top, as the other listings do.
            const rows = await sql.query<RemoteRow>(
                `
                with cursor as (
                    select created_at, uri from remote_posts where origin_app_id = $1 and uri = $3
                )
                select ${REMOTE_POST_COLS} from remote_posts
                 where origin_app_id = $1 and reply_root_uri = $2
                   and ($4::text is null
                        or (space is not null
                            and space ->> 'authority' = $4 and space ->> 'type' = $5 and space ->> 'skey' = $6))
                   and ($3::text is null
                        or not exists (select 1 from cursor)
                        or (created_at, uri) > (select created_at, uri from cursor))
                 order by created_at, uri
                 limit $7
                `,
                [
                    originAppId,
                    rootUri,
                    cursor ?? null,
                    space?.authority ?? null,
                    space?.type ?? null,
                    space?.skey ?? null,
                    limit + 1,
                ],
            );
            const items = rows
                .slice(0, limit)
                .map(toRemotePostRow)
                .filter((r): r is RemotePostRow => r !== null);
            return {
                items,
                nextCursor: rows.length > limit ? (rows[limit - 1]?.uri ?? null) : null,
            };
        },
    };
}
