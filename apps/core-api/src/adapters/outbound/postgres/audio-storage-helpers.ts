import {
    TranscriptEnrichmentRecordSchema,
    type AssessmentEnrichmentRecord,
    type TranscriptEnrichmentRecord,
} from 'shared/types/audio';
import type { ScopedSpaceKey } from 'shared/types/spaces';
import type { StorageService } from '@antiphony/core/services/storage';
import { blobObjectPath } from '../../../lib/blob-path.js';
import { blobSpaceMetadata } from '../../../lib/blob-space.js';
import { cidForBytes } from '../../../lib/cid.js';
import { newTid } from '../../../lib/tid.js';
import type { SqlClient } from '../../../ports/sql-client.js';

/**
 * Layer 1 Postgres/R2 helpers for audio blobs, transcripts, and assessments.
 * Shared by both remote-post processing (Layer 1) and hosted-post processing
 * (Layer 2) so Layer 1 never imports from `appview/`.
 */
export function createAudioStorageHelpers(sql: SqlClient, storage: StorageService) {
    return {
        async readBlobBytes(originAppId: string, blobCid: string): Promise<Uint8Array | null> {
            const path = blobObjectPath(originAppId, blobCid);
            if (!path) return null;
            return storage.download(path);
        },

        async writeDerivedBlob(
            originAppId: string,
            bytes: Uint8Array,
            mimeType: string,
            space?: ScopedSpaceKey,
        ): Promise<string> {
            const buf = Buffer.from(bytes);
            const cid = await cidForBytes(buf);
            const path = blobObjectPath(originAppId, cid);
            if (!path) throw new Error('derived blob path could not be derived');
            // Derived from audio in a space ⇒ private to the same space, so it plays
            // signed too. First write wins, as for uploads (lib/blob-space.ts): an
            // identical derivation already stored keeps the visibility it has.
            if (await storage.stat(path)) return cid;
            await storage.uploadFile(
                buf,
                path,
                mimeType,
                space ? { metadata: blobSpaceMetadata(space) } : undefined,
            );
            return cid;
        },

        async saveTranscript(originAppId: string, record: TranscriptEnrichmentRecord): Promise<void> {
            // Last-write-wins by tenant and subject uri, enforced by the unique
            // index on (origin_app_id, subject_uri) (migration 0006).
            await sql.query(
                `
                insert into audio_transcripts (id, origin_app_id, record, created_at)
                values ($1, $4, $2::jsonb, $3)
                on conflict (origin_app_id, subject_uri) do update
                    set id         = excluded.id,
                        record     = excluded.record,
                        created_at = excluded.created_at
                `,
                [record.id, JSON.stringify(record), record.createdAt, originAppId],
            );
        },

        async getTranscriptBySubjectUri(
            originAppId: string,
            subjectUri: string,
        ): Promise<TranscriptEnrichmentRecord | null> {
            const rows = await sql.query<{ record: unknown }>(
                `select record
                   from audio_transcripts
                  where origin_app_id = $1 and subject_uri = $2
                  limit 1`,
                [originAppId, subjectUri],
            );
            if (rows.length === 0) return null;
            const parsed = TranscriptEnrichmentRecordSchema.safeParse(rows[0].record);
            return parsed.success ? parsed.data : null;
        },

        async saveAssessment(originAppId: string, record: AssessmentEnrichmentRecord): Promise<void> {
            // Last-write-wins by tenant and subject uri (migration 0011).
            await sql.query(
                `
                insert into audio_assessments (id, origin_app_id, record, created_at)
                values ($1, $4, $2::jsonb, $3)
                on conflict (origin_app_id, subject_uri) do update
                    set id         = excluded.id,
                        record     = excluded.record,
                        created_at = excluded.created_at
                `,
                [record.id, JSON.stringify(record), record.createdAt, originAppId],
            );
        },

        newAssessmentId(): string {
            return newTid();
        },

        newTranscriptId(): string {
            return newTid();
        },

        now: (): Date => new Date(),
    };
}
