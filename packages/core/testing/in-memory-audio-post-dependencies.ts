import type { AudioPostRecord, TranscriptEnrichmentRecord } from 'shared/types/audio';
import type { ScopedSpaceKey, SpaceRecord } from 'shared/types/spaces';
import { authorityNotRegistered } from '../appview/services/did-registry';
import { normalizeAtUri } from '../services/space-uri';
import type {
    AudioPostDependencies,
    AudioPostQueryOptions,
    AudioPostThreadOptions,
    RemoteParentPost,
} from '../appview/ports/audio-posts-dependencies';

/**
 * An in-memory `AudioPostDependencies` that behaves like the Postgres binding
 * wherever the port leaves room to differ — held to it by
 * `audio-post-dependencies.contract.ts`, which both run. Service tests that
 * need stored state build on this rather than on a fake of their own, so what
 * they rely on is checked against the real store.
 *
 * The configuration-shaped methods (`getAppDid`, `resolveAudioUrl`,
 * `cidForRecord`, `now`, `newPostId`) take plain defaults; override them per
 * test.
 */
export interface InMemoryAudioPostDependencies extends AudioPostDependencies {
    /** Stored posts, keyed by id: as in Postgres, an id belongs to one tenant. */
    readonly posts: Map<string, AudioPostRecord>;
    /** Registered remote posts available as reply parents, keyed by `${originAppId} ${uri}`. */
    readonly remoteParents: Map<string, RemoteParentPost>;
    /** Spaces that exist, as `spaceKeyOf` writes them. */
    readonly spaces: Set<string>;
    /** Stored blobs and their space, as `{originAppId}/{cid}`; null is public. */
    readonly blobs: Map<string, ScopedSpaceKey | null>;
    /** DIDs each tenant may write under besides its app DID, as `{originAppId}/{did}`. */
    readonly authorities: Set<string>;
    readonly transcripts: Map<string, TranscriptEnrichmentRecord>;
}

/** `{originAppId}/{type}/{skey}` for the app DID's spaces; `{originAppId}@{authority}/{type}/{skey}` for another's. */
export const spaceKeyOf = (originAppId: string, k: ScopedSpaceKey) =>
    `${originAppId}${k.authority !== undefined ? `@${k.authority}` : ''}/${k.type}/${k.skey}`;

/** Postgres order: `(created_at, id)`, so equal timestamps still page stably. */
function compare(a: AudioPostRecord, b: AudioPostRecord): number {
    const t = a.createdAt.getTime() - b.createdAt.getTime();
    return t !== 0 ? t : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Keyset paging with Postgres's semantics: a cursor is a post id in the same
 * tenant, the page starts strictly after it, and a cursor that names no such
 * post (missing, or another tenant's) starts the list over.
 */
function page(
    rows: AudioPostRecord[],
    originAppId: string,
    direction: 'asc' | 'desc',
    limit: number,
    cursorId: string | undefined,
    all: Map<string, AudioPostRecord>,
): AudioPostRecord[] {
    const sorted = [...rows].sort((a, b) => (direction === 'asc' ? compare(a, b) : compare(b, a)));
    const cursor = cursorId ? all.get(cursorId) : undefined;
    const from = cursor && cursor.originAppId === originAppId
        ? sorted.filter((r) => (direction === 'asc' ? compare(r, cursor) > 0 : compare(r, cursor) < 0))
        : sorted;
    return from.slice(0, limit);
}

export function inMemoryAudioPostDependencies(
    overrides: Partial<AudioPostDependencies> = {},
): InMemoryAudioPostDependencies {
    const posts = new Map<string, AudioPostRecord>();
    const remoteParents = new Map<string, RemoteParentPost>();
    const spaces = new Set<string>();
    const blobs = new Map<string, ScopedSpaceKey | null>();
    const authorities = new Set<string>();
    const transcripts = new Map<string, TranscriptEnrichmentRecord>();
    let counter = 0;
    const clone = (r: AudioPostRecord): AudioPostRecord => structuredClone(r);
    const inTenant = (originAppId: string) => [...posts.values()].filter((p) => p.originAppId === originAppId);

    const deps: InMemoryAudioPostDependencies = {
        posts,
        remoteParents,
        spaces,
        blobs,
        authorities,
        transcripts,
        newPostId: () => `3kpost${++counter}aaaaa`,
        getAppDid: (originAppId) => `did:web:${originAppId}.example`,
        now: () => new Date(),
        cidForRecord: async () => `bafyreitestcid${counter}`,
        resolveAudioUrl: async (originAppId, blobCid) => `https://audio.example/${originAppId}/${blobCid}`,

        async savePost(record) {
            const existing = posts.get(record.id);
            if (existing && existing.originAppId !== record.originAppId) {
                throw new Error(`failed to save post "${record.id}": the id belongs to another tenant`);
            }
            const next = clone(record);
            // Like the Postgres upsert: a save without processing state keeps
            // what the processing worker stored.
            if (next.processing === undefined && existing?.processing !== undefined) {
                next.processing = existing.processing;
            }
            posts.set(record.id, next);
        },

        async patchProcessingState(originAppId, postId, patch) {
            const existing = posts.get(postId);
            if (!existing || existing.originAppId !== originAppId) {
                throw new Error(`failed to patch processing state: post "${postId}" not found in origin "${originAppId}"`);
            }
            const merged: Record<string, unknown> = { ...existing.processing };
            for (const [key, value] of Object.entries(patch)) {
                if (value !== undefined) merged[key] = value;
            }
            merged.updatedAt = deps.now();
            posts.set(postId, { ...existing, processing: merged as AudioPostRecord['processing'] });
        },

        async getPostById(originAppId, id) {
            if (!id?.trim()) return null;
            const found = posts.get(id);
            return found && found.originAppId === originAppId ? clone(found) : null;
        },

        async getRemoteParentByUri(originAppId, uri) {
            if (!originAppId?.trim() || !uri?.trim()) return null;
            const found = remoteParents.get(`${originAppId} ${uri}`);
            return found ? structuredClone(found) : null;
        },

        async getPostsByIds(originAppId, ids) {
            return [...new Set(ids)]
                .map((id) => posts.get(id))
                .filter((p): p is AudioPostRecord => p !== undefined && p.originAppId === originAppId)
                .map(clone);
        },

        async getPublicPostById(id) {
            if (!id?.trim()) return null;
            const found = posts.get(id);
            return found && !found.space ? clone(found) : null;
        },

        async queryByAuthor(originAppId, authorId, options: AudioPostQueryOptions = {}) {
            const { kind, excludeSpaceType, limit = 20, cursorId } = options;
            const rows = inTenant(originAppId).filter(
                (p) =>
                    p.authorId === authorId &&
                    (!kind || p.kind === kind) &&
                    (!excludeSpaceType || p.space?.type !== excludeSpaceType),
            );
            return page(rows, originAppId, 'desc', limit, cursorId, posts).map(clone);
        },

        async queryByRootAuthor(originAppId, rootAuthorId, options: AudioPostQueryOptions = {}) {
            const { excludeSpaceType, limit = 20, cursorId } = options;
            const rows = inTenant(originAppId).filter(
                (p) =>
                    p.kind === 'reply' &&
                    p.rootAuthorId === rootAuthorId &&
                    (!excludeSpaceType || p.space?.type !== excludeSpaceType),
            );
            return page(rows, originAppId, 'desc', limit, cursorId, posts).map(clone);
        },

        async queryReplies(originAppId, parentUri, options: AudioPostThreadOptions = {}) {
            const { limit = 50, cursorId } = options;
            const rows = inTenant(originAppId).filter((p) => p.kind === 'reply' && normalizeAtUri(p.reply?.parent.uri ?? '') === parentUri);
            return page(rows, originAppId, 'asc', limit, cursorId, posts).map(clone);
        },

        async queryPublicReplies(originAppId, parentUri, options: AudioPostThreadOptions = {}) {
            const { limit = 50, cursorId } = options;
            const rows = inTenant(originAppId).filter(
                (p) => p.kind === 'reply' && !p.space && normalizeAtUri(p.reply?.parent.uri ?? '') === parentUri,
            );
            return page(rows, originAppId, 'asc', limit, cursorId, posts).map(clone);
        },

        async getTranscriptsBySubjectUris(subjects) {
            const map = new Map<string, TranscriptEnrichmentRecord>();
            for (const { uri } of subjects) {
                const t = transcripts.get(uri);
                if (t) map.set(uri, t);
            }
            return map;
        },

        async getSpace(originAppId, key): Promise<SpaceRecord | null> {
            if (!spaces.has(spaceKeyOf(originAppId, key))) return null;
            const at = new Date('2026-10-07T00:00:00Z');
            return { originAppId, ...key, readPolicy: 'managing-app', writePolicy: 'managing-app', createdAt: at, updatedAt: at };
        },

        // Registration only: custody is always proven here. The Postgres
        // binding also re-proves it.
        async assertWritableAuthority(originAppId, did) {
            if (!authorities.has(`${originAppId}/${did}`)) throw authorityNotRegistered(did);
        },

        async getBlobSpace(originAppId, blobCid) {
            const key = `${originAppId}/${blobCid}`;
            return blobs.has(key) ? { space: blobs.get(key) ?? null } : null;
        },

        ...overrides,
    };
    return deps;
}
