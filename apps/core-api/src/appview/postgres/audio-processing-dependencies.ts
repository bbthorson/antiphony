import type { ProcessingState } from 'shared/types/processing';
import { getAppDid as resolveAppDid } from '../../lib/app-did.js';
import type { SqlClient } from '../../ports/sql-client.js';
import { createAudioStorageHelpers } from '../../adapters/outbound/postgres/audio-storage-helpers.js';
import { postgresAudioPostDependencies } from './audio-posts-dependencies.js';
import type { AudioProcessingDependencies } from '@antiphony/core/ports/audio-processing-dependencies';
import { parsePostUri, postUriOf } from '@antiphony/core/appview/services/audio-posts';
import { normalizeAtUri } from '@antiphony/core/services/space-uri';
import type { StorageService } from '@antiphony/core/services/storage';

/**
 * Postgres-backed `AudioProcessingDependencies` for Layer 2 hosted `posts`.
 *
 * The lease is the whole story here. Claim and release are each logically a
 * read of the current lease followed by a conditional write, and the port's own
 * doc explains at length why a non-atomic version reintroduces the race it
 * exists to close.
 *
 * Both are single statements — the condition moves into the `WHERE` clause
 * and `RETURNING` reports whether it matched. There is no window to interleave
 * in, so there is nothing to serialise.
 *
 * ## Tenancy
 *
 * `claimProcessingLease`'s port doc says it returns false when "the post is
 * gone **or belongs to another tenant**". These bindings scope every statement
 * by `origin_app_id`, which enforces that contract and can only reject a call
 * that was already wrong.
 */

export function postgresAudioProcessingDependencies(
    sql: SqlClient,
    StorageService: StorageService,
): AudioProcessingDependencies {
    const posts = postgresAudioPostDependencies(sql, StorageService);
    const shared = createAudioStorageHelpers(sql, StorageService);
    const now = shared.now;

    return {
        subjectOf: (post) => ({
            uri: postUriOf(post, resolveAppDid),
            postId: post.id,
        }),

        getPostById: (originAppId, postId) => posts.getPostById(originAppId, postId),

        getAppDid(originAppId: string): string {
            return resolveAppDid(originAppId);
        },

        readBlobBytes: shared.readBlobBytes,
        writeDerivedBlob: shared.writeDerivedBlob,
        saveTranscript: shared.saveTranscript,
        getTranscriptBySubjectUri: shared.getTranscriptBySubjectUri,

        async getParentContextByUri(
            originAppId: string,
            parentUri: string,
        ): Promise<{ text?: string; transcript?: string } | null> {
            const parsed = parsePostUri(parentUri);
            const [parentCandidate, transcriptMap] = await Promise.all([
                parsed ? posts.getPostById(originAppId, parsed.id) : Promise.resolve(null),
                posts.getTranscriptsBySubjectUris([{ originAppId, uri: parentUri }]),
            ]);
            const hostedPost =
                parentCandidate &&
                normalizeAtUri(postUriOf(parentCandidate, resolveAppDid)) === normalizeAtUri(parentUri)
                    ? parentCandidate
                    : null;
            let parentText = hostedPost?.text;
            if (!hostedPost) {
                const remoteRows = await sql.query<{ text: string | null }>(
                    `select record ->> 'text' as text
                       from remote_posts
                      where origin_app_id = $1 and uri = $2`,
                    [originAppId, parentUri],
                );
                parentText = remoteRows[0]?.text ?? undefined;
            }
            const parentTranscript = transcriptMap.get(parentUri)?.transcript;
            const transcriptText = parentTranscript
                ? (parentTranscript.text ??
                  parentTranscript.segments.map((s) => s.text).join(' ').trim())
                : undefined;
            if (!parentText && transcriptText === undefined) return null;
            return {
                ...(parentText ? { text: parentText } : {}),
                ...(transcriptText !== undefined ? { transcript: transcriptText } : {}),
            };
        },

        saveAssessment: shared.saveAssessment,
        newAssessmentId: shared.newAssessmentId,

        async patchProcessingState(
            originAppId: string,
            postId: string,
            patch: Partial<Omit<ProcessingState, 'updatedAt'>>,
        ): Promise<void> {
            // A jsonb merge (`||`) touches only the keys in the patch, leaving
            // sibling stages alone, and is driven off the patch's own keys
            // because an allowlist that falls behind the schema drops writes
            // SILENTLY, which for a stage's output means the state reads
            // `ready` while the artifact went nowhere.
            const { leaseUntil, ...rest } = patch as Record<string, unknown>;
            const merge: Record<string, unknown> = { updatedAt: now() };
            for (const [key, value] of Object.entries(rest)) {
                if (value !== undefined) merge[key] = value;
            }

            // `leaseUntil` has its own column, so a patch carrying one is
            // routed there rather than into the jsonb. Nothing does this today
            // — the lease moves through claim/release — but the patch type
            // permits it, and silently dropping it would be the worse failure.
            // A pass can write a variant for a post that is deleted mid-pass. If
            // the delete committed first, this update finds no row, and nothing
            // else will ever name the blob the pass just wrote, so the same
            // statement queues it for the blob drain (specs/deletion.md § 6.2).
            // If this update commits first, the delete finds the CID in the
            // post's state instead. Either way the bytes are collected.
            const written = [
                ...(typeof rest.processedBlobCid === 'string' ? [rest.processedBlobCid] : []),
                ...(Array.isArray(rest.derivedBlobCids) ? (rest.derivedBlobCids as string[]) : []),
            ];
            const rows = await sql.query<{ id: string }>(
                `
                with updated as (
                    update posts
                       set processing  = coalesce(processing, '{}'::jsonb) || $3::jsonb,
                           lease_until = coalesce($4, lease_until)
                     where id = $1 and origin_app_id = $2
                    returning id
                ), orphaned as (
                    insert into blob_deletions (origin_app_id, cid)
                    select distinct $2::text, c from unnest($5::text[]) as c
                     where not exists (select 1 from updated)
                    on conflict (origin_app_id, cid) do update set enqueued_at = now()
                )
                select id from updated
                `,
                [postId, originAppId, JSON.stringify(merge), leaseUntil ?? null, written],
            );

            // Reject a patch to a missing post: a patch aimed at a post that is gone means the caller's view of
            // the world is wrong, and a silent no-op would settle a stage in
            // memory while nothing was written.
            if (rows.length === 0) {
                throw new Error(
                    `[postgres] cannot patch processing state: post "${postId}" not found in tenant "${originAppId}"`,
                );
            }
        },

        async claimProcessingLease(originAppId, postId, leaseUntil): Promise<boolean> {
            // One statement, so there is no read-then-write window for a second
            // runner to slip into.
            //
            // `processing is not null` is load-bearing and not an optimisation:
            // claiming a post that never requested processing would CREATE the
            // processing object, and the service reads a present object as
            // "processing was requested" — so a no-op job would permanently
            // change how that post renders.
            //
            // `lease_until <= now()`: a lease expiring exactly now is expired
            // and claimable.
            const rows = await sql.query<{ id: string }>(
                `
                update posts
                   set lease_until = $3
                 where id = $1
                   and origin_app_id = $2
                   and processing is not null
                   and (lease_until is null or lease_until <= now())
                returning id
                `,
                [postId, originAppId, leaseUntil],
            );
            return rows.length > 0;
        },

        async releaseProcessingLease(originAppId, postId, leaseUntil): Promise<void> {
            // Compare-and-clear. The `lease_until = $3` predicate IS the
            // fencing token: a runner whose lease lapsed mid-pass has already
            // been superseded, and clearing unconditionally there would hand a
            // third runner the post while the second is still working —
            // restoring the exact hazard the lease closes, at the moment the
            // system is already slow enough to have caused it.
            //
            // Set to NULL rather than a past timestamp so "never leased" and
            // "released" are one state, not two that read differently.
            await sql.query(
                `
                update posts
                   set lease_until = null
                 where id = $1 and origin_app_id = $2 and lease_until = $3
                `,
                [postId, originAppId, leaseUntil],
            );
        },

        newTranscriptId: shared.newTranscriptId,

        now,
    };
}
