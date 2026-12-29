import {
    AssessmentEnrichmentRecordSchema,
    TranscriptEnrichmentRecordSchema,
    type AssessmentEnrichmentRecord,
    type AudioPostRecord,
    type TranscriptEnrichmentRecord,
} from 'shared/types/audio';
import type { ProcessingState } from 'shared/types/processing';
import { logger } from '../../../lib/logger.js';
import { cidForRecord } from '../../../lib/cid.js';
import { getAppDid as resolveAppDid } from '../../../lib/app-did.js';
import type { StorageService } from '@antiphony/core/services/storage';
import { normalizeAtUri } from '@antiphony/core/services/space-uri';
import { audioPlaybackUrl, signedAudioPlaybackUrl } from '../../../lib/audio-url.js';
import { blobObjectPath } from '../../../lib/blob-path.js';
import { blobSpaceOf } from '../../../lib/blob-space.js';
import { postgresSpaceDependencies } from './space-dependencies.js';
import { newTid } from '../../../lib/tid.js';
import type { SqlClient } from '../../../ports/sql-client.js';
import { hydrateRows, splitRecord, type PostRow } from './record-mapping.js';
import type {
    AudioPostDependencies,
    AudioPostQueryOptions,
    AudioPostThreadOptions,
    RemoteParentPost,
} from '@antiphony/core/ports/audio-posts-dependencies';

/**
 * Postgres-backed `AudioPostDependencies`.
 *
 * Every query is scoped by tenant (`origin_app_id`), and a row that fails
 * validation is logged and skipped. Three design points:
 *
 * 1. **Cursor pagination is keyset**, resolved in the same statement.
 * 2. **The transcript batch lookup is one statement** (`= any($1)`), with no
 *    chunking.
 * 3. **`savePost` is one upsert**, so a save cannot clobber a
 *    concurrently-written `processing` column.
 */

const SELECT_COLS = 'record, processing, lease_until';

/**
 * Keyset pagination.
 *
 * The cursor resolves inside the same statement as a CTE, so paginating costs
 * one round trip rather than two — which matters on Neon-over-HTTP.
 *
 * **A cursor pointing at a row that does not exist is IGNORED** (the page
 * starts over from the top). That is the reason for the
 * `not exists` arm: without it, `(created_at, id) < (select … )` against an
 * empty subquery yields NULL, which filters out every row — turning a stale
 * cursor from "start over" into "silently empty page".
 *
 * Ordering is `(created_at, id)` rather than `created_at` alone so the sort is
 * total. Both are server-assigned in the same `create` call (`deps.now()` and
 * `newPostId()`), and ids are TIDs, so the tuple is monotonic — but ties in a
 * millisecond are still possible and an unstable sort would drop or repeat rows
 * across pages.
 */
function paginated(where: string, direction: 'asc' | 'desc'): string {
    const cmp = direction === 'desc' ? '<' : '>';
    return `
        with cursor as (
            select created_at, id from posts where id = $CURSOR and origin_app_id = $1
        )
        select ${SELECT_COLS}
          from posts
         where ${where}
           and ($CURSOR::text is null
                or not exists (select 1 from cursor)
                or (created_at, id) ${cmp} (select created_at, id from cursor))
         order by created_at ${direction}, id ${direction}
         limit $LIMIT
    `;
}

/** Bind the two named placeholders to positional ones after the caller's own params. */
function bind(template: string, firstParam: number): string {
    return template
        .replaceAll('$CURSOR', `$${firstParam}`)
        .replaceAll('$LIMIT', `$${firstParam + 1}`);
}

/**
 * `storage` is how a post's audio placement is read (the blob's own metadata,
 * lib/blob-space.ts); only `stat` is used.
 */
export function postgresAudioPostDependencies(
    sql: SqlClient,
    storage: Pick<StorageService, 'stat'>,
): AudioPostDependencies {
    const spaces = postgresSpaceDependencies(sql);
    return {
        assertWritableAuthority: spaces.assertWritableAuthority,

        // A TID is the `rkey` in
        // at://{appDid}/{collection}/{rkey}, so it must be an honest AT-Proto
        // record key regardless of what stores it.
        newPostId(): string {
            return newTid();
        },

        getAppDid(originAppId: string): string {
            return resolveAppDid(originAppId);
        },

        async savePost(record: AudioPostRecord): Promise<void> {
            const split = splitRecord(record);
            // `processing` and `lease_until` are only overwritten when the
            // record being saved actually carries processing state. A create
            // without it must not null out a column the processing worker owns.
            //
            // `id` is the table's whole primary key, so another tenant's post
            // can hold this id. The `where` keeps the upsert from touching it,
            // which makes the statement write nothing — and `returning` is how
            // that is noticed, instead of reporting a post created that isn't.
            const rows = await sql.query<{ id: string }>(
                `
                insert into posts (id, origin_app_id, record, processing, lease_until, created_at)
                values ($1, $2, $3::jsonb, $4::jsonb, $5, $6)
                on conflict (id) do update
                    set record       = excluded.record,
                        created_at   = excluded.created_at,
                        processing   = coalesce(excluded.processing, posts.processing),
                        lease_until  = coalesce(excluded.lease_until, posts.lease_until)
                    where posts.origin_app_id = excluded.origin_app_id
                returning id
                `,
                [
                    record.id,
                    record.originAppId,
                    JSON.stringify(split.record),
                    split.processing ? JSON.stringify(split.processing) : null,
                    split.leaseUntil,
                    split.createdAt,
                ],
            );
            if (rows.length === 0) {
                throw new Error(
                    `failed to save post "${record.id}" in origin "${record.originAppId}": the id belongs to another tenant`,
                );
            }
        },

        async patchProcessingState(
            originAppId: string,
            postId: string,
            patch: Partial<Omit<ProcessingState, 'updatedAt'>>,
        ): Promise<void> {
            const { leaseUntil, ...rest } = patch as Record<string, unknown>;
            const merge: Record<string, unknown> = { updatedAt: new Date() };
            for (const [key, value] of Object.entries(rest)) {
                if (value !== undefined) merge[key] = value;
            }

            const rows = await sql.query<{ id: string }>(
                `
                update posts
                   set processing  = coalesce(processing, '{}'::jsonb) || $3::jsonb,
                       lease_until = coalesce($4, lease_until)
                 where id = $1 and origin_app_id = $2
                returning id
                `,
                [postId, originAppId, JSON.stringify(merge), leaseUntil ?? null],
            );

            if (rows.length === 0) {
                throw new Error(
                    `failed to patch processing state: post "${postId}" not found in origin "${originAppId}"`,
                );
            }
        },

        async getPostById(originAppId: string, id: string): Promise<AudioPostRecord | null> {
            if (!id?.trim()) return null;
            // Tenancy is a predicate, not a post-read check: a post owned by
            // another origin app is invisible, and doing it in SQL means it can
            // never be forgotten by a later edit.
            const rows = await sql.query<PostRow>(
                `select ${SELECT_COLS} from posts where id = $1 and origin_app_id = $2`,
                [id, originAppId],
            );
            return rows.length > 0 ? hydrateRows(rows)[0] ?? null : null;
        },

        async getRemoteParentByUri(originAppId: string, uri: string): Promise<RemoteParentPost | null> {
            if (!originAppId?.trim() || !uri?.trim()) return null;
            const rows = await sql.query<{
                uri: string;
                cid: string;
                repo_did: string;
                in_space: boolean;
                is_reply: boolean;
            }>(
                `select uri, cid, repo_did, space is not null as in_space, reply_root_uri is not null as is_reply
                   from remote_posts
                  where origin_app_id = $1 and uri = $2`,
                [originAppId, uri],
            );
            const row = rows[0];
            if (!row) return null;
            return {
                uri: row.uri,
                cid: row.cid,
                repoDid: row.repo_did,
                kind: row.is_reply ? 'reply' : 'prompt',
                inSpace: row.in_space,
            };
        },

        async getPostsByIds(originAppId: string, ids: string[]): Promise<AudioPostRecord[]> {
            const wanted = ids.filter((id) => id?.trim());
            if (wanted.length === 0) return [];
            // Tenancy in the predicate, as in `getPostById`.
            const rows = await sql.query<PostRow>(
                `select ${SELECT_COLS} from posts where id = any($1::text[]) and origin_app_id = $2`,
                [wanted, originAppId],
            );
            return hydrateRows(rows);
        },

        async getPublicPostById(id: string): Promise<AudioPostRecord | null> {
            if (!id?.trim()) return null;
            // Flat posts only (`record->'space' is null`): a space post is
            // never visible to a non-tenant caller.
            const rows = await sql.query<PostRow>(
                `select ${SELECT_COLS} from posts where id = $1 and record->'space' is null`,
                [id],
            );
            return rows.length > 0 ? hydrateRows(rows)[0] ?? null : null;
        },

        async queryByAuthor(
            originAppId: string,
            authorId: string,
            options?: AudioPostQueryOptions,
        ): Promise<AudioPostRecord[]> {
            if (!originAppId?.trim() || !authorId?.trim()) return [];
            const { kind, excludeSpaceType, limit = 20, cursorId } = options ?? {};

            const params: unknown[] = [originAppId, authorId];
            let where = 'origin_app_id = $1 and author_id = $2';
            if (kind) {
                params.push(kind);
                where += ` and kind = $${params.length}`;
            }
            if (excludeSpaceType) {
                params.push(excludeSpaceType);
                // `is distinct from` keeps flat posts where `space_type is null`.
                where += ` and space_type is distinct from $${params.length}`;
            }
            params.push(cursorId ?? null, limit);
            const rows = await sql.query<PostRow>(
                bind(paginated(where, 'desc'), params.length - 1),
                params,
            );
            return hydrateRows(rows);
        },

        async queryByRootAuthor(
            originAppId: string,
            rootAuthorId: string,
            options?: AudioPostQueryOptions,
        ): Promise<AudioPostRecord[]> {
            if (!originAppId?.trim() || !rootAuthorId?.trim()) return [];
            const { excludeSpaceType, limit = 20, cursorId } = options ?? {};
            // Explicitly filter `kind = 'reply'` so the Postgres query planner
            // matches the partial index `posts_root_author_created_idx` (where kind = 'reply').
            const params: unknown[] = [originAppId, rootAuthorId];
            let where = "origin_app_id = $1 and root_author_id = $2 and kind = 'reply'";
            if (excludeSpaceType) {
                params.push(excludeSpaceType);
                where += ` and space_type is distinct from $${params.length}`;
            }
            params.push(cursorId ?? null, limit);
            const rows = await sql.query<PostRow>(
                bind(paginated(where, 'desc'), params.length - 1),
                params,
            );
            return hydrateRows(rows);
        },

        async queryReplies(
            originAppId: string,
            parentUri: string,
            options?: AudioPostThreadOptions,
        ): Promise<AudioPostRecord[]> {
            if (!originAppId?.trim() || !parentUri?.trim()) return [];
            const { limit = 50, cursorId } = options ?? {};
            // Ascending — thread reading order.
            // Explicitly filter `kind = 'reply'` so the Postgres query planner
            // matches the partial index `posts_reply_parent_created_idx` (where kind = 'reply').
            const rows = await sql.query<PostRow>(
                bind(paginated("origin_app_id = $1 and reply_parent_uri = $2 and kind = 'reply'", 'asc'), 3),
                [originAppId, parentUri, cursorId ?? null, limit],
            );
            return hydrateRows(rows);
        },

        async queryPublicReplies(
            originAppId: string,
            parentUri: string,
            options?: AudioPostThreadOptions,
        ): Promise<AudioPostRecord[]> {
            if (!originAppId?.trim() || !parentUri?.trim()) return [];
            const { limit = 50, cursorId } = options ?? {};
            const rows = await sql.query<PostRow>(
                bind(
                    paginated(
                        "origin_app_id = $1 and reply_parent_uri = $2 and kind = 'reply' and record->'space' is null",
                        'asc',
                    ),
                    3,
                ),
                [originAppId, parentUri, cursorId ?? null, limit],
            );
            return hydrateRows(rows);
        },

        async getTranscriptsBySubjectUris(subjects): Promise<Map<string, TranscriptEnrichmentRecord>> {
            const map = new Map<string, TranscriptEnrichmentRecord>();
            const unique = Array.from(
                new Map(subjects.filter((s) => s.uri?.trim()).map((s) => [`${s.originAppId} ${s.uri}`, s])).values(),
            );
            if (unique.length === 0) return map;

            // One statement over (tenant, subject) pairs: a transcript is keyed
            // by both (migration 0006), so one tenant never reads another's.
            const rows = await sql.query<{ record: unknown }>(
                `
                select t.record
                  from audio_transcripts t
                  join unnest($1::text[], $2::text[]) as s(origin_app_id, uri)
                    on t.origin_app_id = s.origin_app_id and t.subject_uri = s.uri
                `,
                [unique.map((s) => s.originAppId), unique.map((s) => s.uri)],
            );

            for (const row of rows) {
                const parsed = TranscriptEnrichmentRecordSchema.safeParse(row.record);
                if (!parsed.success) {
                    logger.error(
                        { issues: parsed.error.issues },
                        '[postgres] transcript enrichment validation failed; skipping',
                    );
                    continue;
                }
                map.set(normalizeAtUri(parsed.data.subject.uri), parsed.data);
            }
            return map;
        },

        async getAssessmentsBySubjectUris(subjects): Promise<Map<string, AssessmentEnrichmentRecord>> {
            const map = new Map<string, AssessmentEnrichmentRecord>();
            const unique = Array.from(
                new Map(subjects.filter((s) => s.uri?.trim()).map((s) => [`${s.originAppId} ${s.uri}`, s])).values(),
            );
            if (unique.length === 0) return map;

            const rows = await sql.query<{ record: unknown }>(
                `
                select a.record
                  from audio_assessments a
                  join unnest($1::text[], $2::text[]) as s(origin_app_id, uri)
                    on a.origin_app_id = s.origin_app_id and a.subject_uri = s.uri
                `,
                [unique.map((s) => s.originAppId), unique.map((s) => s.uri)],
            );

            for (const row of rows) {
                const parsed = AssessmentEnrichmentRecordSchema.safeParse(row.record);
                if (!parsed.success) {
                    logger.error(
                        { issues: parsed.error.issues },
                        '[postgres] assessment enrichment validation failed; skipping',
                    );
                    continue;
                }
                map.set(normalizeAtUri(parsed.data.subject.uri), parsed.data);
            }
            return map;
        },

        resolveAudioUrl(originAppId, blobCid, space): Promise<string | null> {
            // No storage call: the proxy URL is derived from the tenancy + CID,
            // so hydrating a post costs no round trip per audio embed. Audio in a
            // space gets a signed, expiring URL instead (lib/playback-signature.ts),
            // or none at all if this deployment can't sign.
            if (space) return signedAudioPlaybackUrl(originAppId, blobCid);
            return Promise.resolve(audioPlaybackUrl(originAppId, blobCid));
        },

        getSpace(originAppId, key) {
            return spaces.getSpace(originAppId, key);
        },

        async getBlobSpace(originAppId, blobCid) {
            const path = blobObjectPath(originAppId, blobCid);
            if (!path) return null;
            const stat = await storage.stat(path);
            return stat ? { space: blobSpaceOf(stat.metadata) } : null;
        },

        cidForRecord,

        now(): Date {
            return new Date();
        },
    };
}
