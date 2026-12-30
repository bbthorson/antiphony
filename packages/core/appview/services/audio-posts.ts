import {
    AudioPostRecordSchema,
    type AssessmentEnrichmentRecord,
    type AssessmentView,
    type AudioPostRecord,
    type AudioPostView,
    type AudioEmbed,
    type AudioEmbedView,
    type ReplyRef,
    type TranscriptEnrichmentRecord,
    type ViewerState,
} from 'shared/types/audio';
import type { SpaceAuthor, SpacePlacement } from 'shared/types/spaces';
import { EMBED_NSID } from 'shared/nsid';
import {
    toProcessingView,
    resolveAudioVariant,
    type ResolvedProcessing,
} from 'shared/types/processing';
import { ForbiddenError, NotFoundError, ServiceError, ValidationError } from 'shared/errors';
import type {
    AudioPostDependencies,
    AudioPostQueryOptions,
    AudioPostThreadOptions,
} from '../ports/audio-posts-dependencies';
import { NSID } from 'shared/nsid';
import { AtUri, SPACE_URI_PREFIX, SpaceRef, isValidDid, isValidNsid, isValidRecordKey } from '@atproto/syntax';
import { normalizeAtUri } from '../../services/space-uri';

/**
 * AudioPostService — CRUD + batched hydration for the Antiphony canonical
 * `dev.antiphony.audio.post` model.
 *
 * Three model rules this service enforces (documented on the lexicons docs
 * page, apps/docs/src/content/docs/lexicons/overview.md):
 *  1. `kind` is derived from `reply` presence at write time (cheap index).
 *  2. The transcript is platform enrichment, **lifted into the embed view at
 *     read time** — never stored on the canonical record.
 *  3. The stored audio is a content CID (`BlobRef.ref.$link`); the view
 *     carries a playback URL resolved from it (the core's audio proxy; since
 *     0.5.0 stable and unsigned — signed playback for private spaces is
 *     specs/spaces.md Phase 2).
 */

export interface CreateAudioPostInput {
    /** Multi-tenant isolation key — the origin app creating the post. */
    originAppId: string;
    /** Authoring user id. */
    authorId: string;
    /** Optional AT Protocol identity of the author. */
    authorDid?: string;
    /** Optional org context. */
    orgId?: string | null;
    /** User-authored text. May be empty for pure-audio posts. */
    text: string;
    /** Optional headline (prompt feature only). */
    title?: string;
    /** The uploaded audio attachment. */
    embed?: AudioEmbed;
    /** Present ⇒ this post is a reply (StrongRef root + parent). */
    reply?: ReplyRef;
    /**
     * Optional tenant-asserted opaque author id for the thread root when
     * replying to a registered remote prompt (whose record has no hosted
     * `authorId`). Defaults to the remote post's `repoDid` when omitted.
     * Refused on prompts or when it disagrees with a hosted parent's root
     * author. Storage-layer only — never enters `canonicalPostRecord` / CID.
     */
    rootAuthorId?: string;
    /**
     * The space to create the post in (specs/spaces.md). A reply to a post in a
     * space is created in that space, and naming any other is refused; a reply
     * to a flat post may name a space. Absent ⇒ a flat, public post, or the
     * parent's space for a reply.
     */
    space?: { type: string; skey: string };
    /**
     * Whose DID is the author segment when the post lands in a space
     * (specs/audio-service-and-groups.md G5). `authority` (the default) is the
     * tenant's app DID; `actor` is `authorDid`, which must then be a valid DID.
     * `actor` on a post that lands flat is refused.
     */
    spaceAuthor?: SpaceAuthor;
    /**
     * The post's `at://` authority when it isn't the tenant's app DID: a DID the
     * tenant registered (specs/did-plc-and-multi-did-tenancy.md §3). A reply
     * always has its parent's; naming another is refused. Naming the app DID
     * itself is the same as omitting it.
     */
    authority?: string;
    /** BCP-47 language tags. */
    langs?: string[];
    /** Author self-label values. */
    selfLabels?: string[];
    /**
     * Resolved initial per-stage processing status, when the app opted
     * into processing. The caller (route) resolves the request against the
     * deployment's capabilities into `pending`/`skipped`; the service just
     * stamps `updatedAt` and stores it. Absent ⇒ no processing.
     */
    processing?: ResolvedProcessing;
}

/**
 * Build a record's canonical uri, flat or in a space:
 *
 *     at://{authority}/{collection}/{rkey}                                            flat (public)
 *     at:space/{authority}/{type}/{skey}/{authorSegment}/{collection}/{rkey}          in a space
 *
 * The authority is the tenant's **app DID** — the repo owner under Antiphony's
 * app-as-repo-owner custody model (Model B), NOT the author. Author identity
 * (`authorId`/`authorDid`) stays on the record as attribution facets; inside a
 * space the protocol also needs an author segment, which is the placement's
 * `authorSegment`: the authority's DID, or a member's own DID for a member's
 * record (specs/audio-service-and-groups.md G5). Call sites resolve
 * the app DID from the record's `originAppId` via `deps.getAppDid` and pass it
 * in, so this stays a pure function with no hidden config lookup.
 *
 * The flat shape is built by hand so it stays byte-identical to every URI
 * already handed out. The space shape is built by `@atproto/syntax`
 * (`SpaceRef#recordUri`), after every part is checked with its validators: a URI is
 * sealed into each reply's StrongRef, so a malformed one can never be minted.
 */
export function buildRecordUri(parts: {
    authority: string;
    collection: string;
    rkey: string;
    space?: SpacePlacement;
}): string {
    const { authority, collection, rkey, space } = parts;
    if (!space) return `at://${authority}/${collection}/${rkey}`;
    const { type, skey, authorSegment } = space;
    if (!isValidNsid(type)) throw new ValidationError(`Invalid space type (must be an NSID): ${type}`);
    if (!isValidRecordKey(skey)) throw new ValidationError(`Invalid space key (must be a record key): ${skey}`);
    if (!isValidDid(authorSegment)) throw new ValidationError(`Invalid space author segment (must be a DID): ${authorSegment}`);
    if (!isValidDid(authority)) throw new ValidationError(`Invalid space authority DID: ${authority}`);
    if (!isValidNsid(collection)) throw new ValidationError(`Invalid collection NSID: ${collection}`);
    if (!isValidRecordKey(rkey)) throw new ValidationError(`Invalid record key: ${rkey}`);
    return new SpaceRef(authority, type, skey).recordUri(authorSegment, collection, rkey).toString();
}

/** Reject a placement whose parts aren't valid atproto syntax (NSID, record key, DID). */
function assertValidPlacement(space: SpacePlacement): void {
    if (!isValidNsid(space.type)) throw new ValidationError(`Invalid space type (must be an NSID): ${space.type}`);
    if (!isValidRecordKey(space.skey)) throw new ValidationError(`Invalid space key (must be a record key): ${space.skey}`);
    if (!isValidDid(space.authorSegment)) {
        throw new ValidationError(`Invalid space author segment (must be a DID): ${space.authorSegment}`);
    }
}

/**
 * Build a post's canonical uri. `space` is the post's own placement (absent for
 * a flat post). Exported so the threading query and the StrongRefs handed to
 * clients are generated by the same rule.
 */
export function buildPostUri(appDid: string, rkey: string, space?: SpacePlacement): string {
    return buildRecordUri({ authority: appDid, collection: NSID.AudioPost, rkey, ...(space ? { space } : {}) });
}

/** A post uri, parsed: its authority, its rkey and, for a post in a space, its placement. */
export interface ParsedPostUri {
    authority: string;
    id: string;
    space?: SpacePlacement;
}

/**
 * A post's `at://` authority: the DID it was written under, or the tenant's app
 * DID when it names none (every post written before a tenant could act under
 * another DID).
 */
function authorityOf(
    record: Pick<AudioPostRecord, 'originAppId' | 'authority'>,
    getAppDid: (originAppId: string) => string,
): string {
    return record.authority ?? getAppDid(record.originAppId);
}

/** A stored post's canonical uri. */
export function postUriOf(
    record: Pick<AudioPostRecord, 'originAppId' | 'authority' | 'id' | 'space'>,
    getAppDid: (originAppId: string) => string,
): string {
    return buildPostUri(authorityOf(record, getAppDid), record.id, record.space);
}

/**
 * Parse a post uri, flat or in a space — the inverse of `buildPostUri`.
 * With `expectedAuthority`, ONLY a uri under that authority parses.
 *
 * Without it, any authority parses, and the CALLER must check the parsed
 * authority against the stored post's (`authorityOf`) after a tenant-scoped
 * lookup by id. That pair is what keeps a forged or cross-tenant reference from
 * resolving: the lookup can only find the caller's own post, and the authority
 * must be the one that post was written under. `resolveReplyBranch` does
 * exactly that, since a tenant's posts may sit under several DIDs.
 *
 * Returns null for a malformed/empty/non-matching uri, and for any collection
 * other than the audio-post one. Strict: an alpha-era space uri
 * (`at://{authority}/space/…`) is null. Normalize one read out of a stored
 * record with `normalizeAtUri` (`./space-uri`) first.
 */
export function parsePostUri(uri: string, expectedAuthority?: string): ParsedPostUri | null {
    if (uri.startsWith(SPACE_URI_PREFIX)) return parseSpacePostUri(uri, expectedAuthority);
    const AT = 'at://';
    if (!uri.startsWith(AT)) return null;
    // Segments: [authority, collection, rkey] for a flat uri. filter(Boolean)
    // drops empty segments so a trailing slash (or `//`) doesn't yield an empty
    // id.
    const segments = uri.slice(AT.length).split('/').filter(Boolean);
    const authority = segments[0];
    if (!authority || !isValidDid(authority)) return null;
    if (expectedAuthority !== undefined && authority !== expectedAuthority) return null;

    // A well-formed flat post uri is exactly [authority, collection, rkey].
    if (segments.length !== 3) return null;
    // Collection MUST be the audio-post collection — reject cross-collection spoofing.
    if (segments[1] !== NSID.AudioPost) return null;
    const rkey = segments[2];
    return rkey && rkey.trim() ? { authority, id: rkey } : null;
}

/** The space shape, read by `@atproto/syntax` and then held to the same rules as a flat uri. */
function parseSpacePostUri(uri: string, expectedAuthority: string | undefined): ParsedPostUri | null {
    let parsed: AtUri;
    try {
        parsed = new AtUri(uri);
    } catch {
        return null;
    }
    const authority = parsed.spaceDid;
    if (!parsed.isSpace || !authority) return null;
    if (expectedAuthority !== undefined && authority !== expectedAuthority) return null;
    const { spaceType, skey, authorDid } = parsed;
    if (!spaceType || !skey || !authorDid) return null;
    if (parsed.collection !== NSID.AudioPost) return null;
    const rkey = parsed.rkey;
    if (!rkey || !isValidRecordKey(rkey)) return null;
    // Round-trip: a uri this service would not have built itself isn't one of its posts.
    const space: SpacePlacement = { type: spaceType, skey, authorSegment: authorDid };
    try {
        if (buildPostUri(authority, rkey, space) !== uri) return null;
    } catch {
        return null;
    }
    return { authority, id: rkey, space };
}

/** The post id (rkey) of a post uri, flat or in a space. See `parsePostUri`. */
export function parsePostId(uri: string, expectedAuthority?: string): string | null {
    return parsePostUri(uri, expectedAuthority)?.id ?? null;
}

/**
 * The `code` of a reply whose StrongRef CID doesn't match the stored record
 * (400). XRPC answers it as the named error `ReplyCidMismatch`.
 */
export const REPLY_CID_MISMATCH = 'REPLY_CID_MISMATCH';

class ReplyCidMismatchError extends ServiceError {
    constructor(message: string) {
        super(message, 400, undefined, REPLY_CID_MISMATCH);
        this.name = 'ReplyCidMismatchError';
    }
}

/** Same space: the same type, key and author segment. */
function samePlacement(a: SpacePlacement | undefined, b: SpacePlacement | undefined): boolean {
    if (!a || !b) return a === b;
    return a.type === b.type && a.skey === b.skey && a.authorSegment === b.authorSegment;
}

/**
 * Project the post's public lexicon fields into the canonical
 * `dev.antiphony.audio.post` record shape — the object whose DAG-CBOR
 * encoding the record CID is computed over.
 *
 * Rules that keep the CID deterministic and atproto-faithful:
 *  - Public lexicon fields ONLY — storage/tenancy fields (`id`,
 *    `originAppId`, `authorId`, `kind`, `threadParticipants`) never enter
 *    the hash, so re-indexing can't change a record's identity.
 *  - Absent optionals are OMITTED (never `undefined`/`null` placeholders).
 *  - `createdAt` is the ISO-8601 string, as the lexicon stores it.
 *  - `selfLabels` is expanded to the lexicon's
 *    `com.atproto.label.defs#selfLabels` union shape.
 */
export function canonicalPostRecord(input: {
    text: string;
    title?: string;
    embed?: AudioEmbed;
    reply?: ReplyRef;
    langs?: string[];
    selfLabels?: string[];
    createdAt: Date;
}): Record<string, unknown> {
    return {
        $type: NSID.AudioPost,
        text: input.text,
        ...(input.title !== undefined ? { title: input.title } : {}),
        // Field-by-field (not a spread): a spread would carry explicitly-
        // `undefined` optionals through, and DAG-CBOR encoding throws on
        // `undefined` — omission is the only valid "absent".
        ...(input.embed !== undefined
            ? {
                  embed: {
                      $type: EMBED_NSID.Audio,
                      audio: input.embed.audio,
                      ...(input.embed.durationMs !== undefined ? { durationMs: input.embed.durationMs } : {}),
                      ...(input.embed.alt !== undefined ? { alt: input.embed.alt } : {}),
                      ...(input.embed.waveform !== undefined ? { waveform: input.embed.waveform } : {}),
                  },
              }
            : {}),
        ...(input.reply !== undefined ? { reply: input.reply } : {}),
        ...(input.langs !== undefined ? { langs: input.langs } : {}),
        ...(input.selfLabels !== undefined && input.selfLabels.length > 0
            ? {
                  labels: {
                      $type: 'com.atproto.label.defs#selfLabels',
                      values: input.selfLabels.map((val) => ({ val })),
                  },
              }
            : {}),
        createdAt: input.createdAt.toISOString(),
    };
}

export class AudioPostService {
    constructor(private readonly deps: AudioPostDependencies) {}

    /**
     * Create a canonical post. Derives `kind` from `reply` presence and drops
     * `title` on replies (the record invariant forbids it). The record is
     * schema-validated before it's persisted.
     */
    async createPost(input: CreateAudioPostInput): Promise<AudioPostRecord> {
        const kind: AudioPostRecord['kind'] = input.reply ? 'reply' : 'prompt';

        if (!input.reply && input.rootAuthorId !== undefined) {
            throw new ValidationError('rootAuthorId is only valid on replies');
        }

        // Reply gating: resolve the parent to authorize the reply and derive
        // the branch metadata (participant pair + rootAuthorId recipient facet).
        // Prompts have no parent, so they skip this.
        const branch = input.reply
            ? await this.resolveReplyBranch(input.originAppId, input.authorId, input.reply, input.rootAuthorId)
            : undefined;
        const authority = this.authorityFor(input, branch);
        // Writing under another DID needs it registered to this tenant, with
        // custody still proven. The app DID is proven at the auth boundary.
        if (authority !== undefined) await this.deps.assertWritableAuthority(input.originAppId, authority);
        const space = this.placementFor(input, branch?.space, authority);
        // A space the request named (a prompt's, or a reply's to a flat
        // parent) must exist; an inherited one does, because the parent is in it.
        if (space && !branch?.space) await this.assertSpaceExists(input.originAppId, space, authority);
        if (input.embed) await this.assertAudioPlacement(input.originAppId, input.embed.audio.ref.$link, space, authority);

        const createdAt = this.deps.now();
        // Replies carry no title (record invariant); only prompts do.
        const title = kind === 'prompt' ? input.title : undefined;

        // Record CID — computed over the canonical lexicon projection (public
        // fields only) BEFORE persisting, so the stored record and every
        // StrongRef built from it carry a verifiable content address.
        const cid = await this.deps.cidForRecord(
            canonicalPostRecord({
                text: input.text,
                title,
                embed: input.embed,
                reply: input.reply,
                langs: input.langs,
                selfLabels: input.selfLabels,
                createdAt,
            }),
        );

        // Initial processing state — the caller already resolved the
        // request against deployment capabilities into per-stage
        // pending/skipped; we just stamp the clock. Storage-layer, not in the
        // CID above.
        const processing = input.processing
            ? { ...input.processing, updatedAt: createdAt }
            : undefined;

        const record = AudioPostRecordSchema.parse({
            id: this.deps.newPostId(),
            cid,
            originAppId: input.originAppId,
            authorId: input.authorId,
            authorDid: input.authorDid,
            orgId: input.orgId ?? undefined,
            kind,
            threadParticipants: branch?.participants,
            rootAuthorId: branch?.rootAuthorId,
            processing,
            space,
            ...(authority !== undefined ? { authority } : {}),
            text: input.text,
            title,
            embed: input.embed,
            reply: input.reply,
            langs: input.langs,
            selfLabels: input.selfLabels,
            createdAt,
        });

        await this.deps.savePost(record);
        return record;
    }

    /**
     * Re-stamp a post's async processing state and return the updated record —
     * the write half of the "trigger enrichment after the fact" PATCH. Only the
     * post's **author** may do it. `resolved` is the per-stage state the caller
     * already resolved against deployment capabilities (`pending`/`skipped`);
     * this merges it over any existing state (so re-requesting `denoise` never
     * clobbers a `ready` `transcribe`) and stamps `updatedAt`.
     *
     * `processing` is storage-layer (NOT in the lexicon or the record CID), so
     * this mutates NO public field and the record's content address is
     * unchanged — the post keeps its identity. Content edits are deliberately
     * out of scope: they would change the CID.
     */
    async setProcessing(
        originAppId: string,
        id: string,
        actorUid: string,
        resolved: ResolvedProcessing,
    ): Promise<AudioPostRecord> {
        const record = await this.deps.getPostById(originAppId, id);
        if (!record) {
            throw new NotFoundError('Post not found');
        }
        if (record.authorId !== actorUid) {
            throw new ForbiddenError('Only the author can trigger processing');
        }
        if (!record.embed) {
            throw new ValidationError('Post has no audio to process');
        }

        if (this.deps.patchProcessingState) {
            await this.deps.patchProcessingState(originAppId, id, resolved);
            const fresh = await this.deps.getPostById(originAppId, id);
            return (
                fresh ?? {
                    ...record,
                    processing: {
                        ...record.processing,
                        ...resolved,
                        updatedAt: this.deps.now(),
                    },
                }
            );
        }

        const updated: AudioPostRecord = {
            ...record,
            processing: {
                ...record.processing,
                ...resolved,
                updatedAt: this.deps.now(),
            },
        };
        await this.deps.savePost(updated);
        return updated;
    }

    /**
     * Where a new post lives (specs/spaces.md). A reply's placement is at least
     * as restrictive as its parent's, never less:
     *  - a reply to a post in a space lives in that space, always: a public
     *    reply to a private post would publish part of a private conversation.
     *    Naming a different space is refused rather than ignored.
     *  - a reply to a flat post, like a prompt, lives in the space it names, or
     *    is flat. (A public prompt whose replies only some can hear is what Vox
     *    Pop's per-prompt reply spaces are; cross-repo-design.md §3.2.)
     * The author segment is chosen per post, not inherited from the parent
     * (specs/audio-service-and-groups.md G5): the authority's DID (the tenant's
     * app DID) by default, for what the authority keeps; the acting actor's own
     * DID for a member's record (`spaceAuthor: 'actor'`). The person is also the
     * out-of-CID `authorId` / `authorDid` facets either way.
     */
    private placementFor(
        input: CreateAudioPostInput,
        parentSpace: SpacePlacement | undefined,
        authority: string | undefined,
    ): SpacePlacement | undefined {
        const named = input.space;
        if (parentSpace && named && (named.type !== parentSpace.type || named.skey !== parentSpace.skey)) {
            throw new ValidationError("A reply to a post in a space is created in that space; it can't name another");
        }
        const where = parentSpace ?? named;
        if (!where) {
            if (input.spaceAuthor === 'actor') {
                throw new ValidationError("spaceAuthor 'actor' needs a post in a space; a flat post has no author segment");
            }
            return undefined;
        }
        const placement = { type: where.type, skey: where.skey, authorSegment: this.authorSegmentFor(input, authority) };
        if (!parentSpace) assertValidPlacement(placement);
        return placement;
    }

    /** The author segment of a new post in a space: the authority's DID, or the acting actor's. */
    private authorSegmentFor(input: CreateAudioPostInput, authority: string | undefined): string {
        if (input.spaceAuthor !== 'actor') return authority ?? this.deps.getAppDid(input.originAppId);
        if (!input.authorDid || !isValidDid(input.authorDid)) {
            throw new ValidationError("spaceAuthor 'actor' needs the acting actor's DID (X-Antiphony-Acting-Actor-Did)");
        }
        return input.authorDid;
    }

    /**
     * A new post's authority, as stored: undefined for the tenant's app DID.
     * A reply has its parent's, always: its URI and its parent's must name the
     * same repo, or a thread would straddle two owners. A prompt has the one it
     * names. Naming the app DID is normalised to undefined, so a post's stored
     * shape doesn't depend on how the request spelled it.
     */
    private authorityFor(
        input: CreateAudioPostInput,
        branch: { authority?: string; remoteParent?: boolean } | undefined,
    ): string | undefined {
        const appDid = this.deps.getAppDid(input.originAppId);
        const named = input.authority === appDid ? undefined : input.authority;
        if (named !== undefined && !isValidDid(named)) throw new ValidationError(`Invalid authority (must be a DID): ${named}`);
        if (branch && !branch.remoteParent) {
            if (input.authority !== undefined && named !== branch.authority) {
                throw new ValidationError("A reply has its parent's authority; it can't name another");
            }
            return branch.authority;
        }
        return named;
    }

    /** A space a post names must exist for this tenant, under the post's authority. */
    private async assertSpaceExists(originAppId: string, space: SpacePlacement, authority: string | undefined): Promise<void> {
        const found = await this.deps.getSpace(originAppId, {
            type: space.type,
            skey: space.skey,
            ...(authority !== undefined ? { authority } : {}),
        });
        if (!found) throw new NotFoundError('Space not found');
    }

    /**
     * The audio must live where the post does: uploaded into the post's space
     * for a post in a space, public for a flat post. Otherwise a private post's
     * audio would be publicly playable, or a public post's unplayable. Audio
     * that isn't stored at all is left to fail as it always has (at playback),
     * so flat posts behave exactly as before Phase 2.
     */
    private async assertAudioPlacement(
        originAppId: string,
        blobCid: string,
        space: SpacePlacement | undefined,
        authority: string | undefined,
    ): Promise<void> {
        const stored = await this.deps.getBlobSpace(originAppId, blobCid);
        if (!stored) {
            if (space) throw new ValidationError('Audio not found: upload it into the space first');
            return;
        }
        const where = stored.space;
        if (space && (where?.type !== space.type || where?.skey !== space.skey || where?.authority !== authority)) {
            throw new ValidationError(
                where
                    ? 'This audio was uploaded into a different space'
                    : 'This audio was uploaded as public; upload it into the space to post it there',
            );
        }
        if (!space && where) {
            throw new ValidationError('This audio was uploaded into a space; a public post can\'t use it');
        }
    }

    /**
     * Authorize a reply and resolve its branch metadata (§6 "Reply gating"):
     * the participant pair AND the `rootAuthorId` recipient facet. Throws when
     * the parent is missing/cross-tenant (404), when the StrongRefs don't name
     * the stored records (400, `REPLY_CID_MISMATCH` for a CID), or when the
     * author isn't allowed to reply (403).
     *
     * The StrongRefs are sealed into the reply's CID, so they must be true when
     * written (cross-repo-design.md §3.4): `reply.parent.cid` must be the
     * parent's stored CID, and `reply.root` must be the thread's root as the
     * parent already records it — the parent itself when it's a prompt, else
     * the parent's own `reply.root`. That check needs no second read.
     *
     * - parent is the **prompt** (thread-root): any authenticated author may
     *   answer (the app's default audience policy); the branch opens with
     *   `{ creator (prompt author), this responder }`.
     * - parent is a **reply**: only the branch's existing participants may
     *   continue — the pair is inherited unchanged. Keying off the branch pair
     *   (not `parent.author`) is what lets the creator ↔ responder back-and-forth
     *   continue past the second turn.
     *
     * `rootAuthorId` is the author of the thread ROOT (the prompt) — the reply's
     * recipient. It's derived from the parent WITHOUT an extra read, inherited
     * down the branch exactly like `threadParticipants`:
     *  - parent is the **prompt** ⇒ the prompt IS the root, so `rootAuthorId =
     *    parent.authorId`.
     *  - parent is a **reply** ⇒ inherit `parent.rootAuthorId` (the record schema
     *    stamps it on every reply, so a reply parent always carries it).
     * This keeps the root recipient a pure function of the already-fetched
     * parent — no dependency on `reply.root.uri`'s authority, no thread walk.
     */
    private async resolveReplyBranch(
        originAppId: string,
        authorId: string,
        reply: ReplyRef,
        rootAuthorId?: string,
    ): Promise<{ participants: string[]; rootAuthorId: string; space?: SpacePlacement; authority?: string; remoteParent?: boolean }> {
        const getAppDid = (id: string) => this.deps.getAppDid(id);
        const parsed = parsePostUri(reply.parent.uri);
        const parent = parsed ? await this.deps.getPostById(originAppId, parsed.id) : null;
        // The uri must name the parent where it actually lives: a real post id
        // under a different authority, or a different (or missing) space, is a
        // forged reference, and is treated exactly like a missing parent. The
        // lookup above is tenant-scoped, so another tenant's post never matches.
        const hostedParent =
            parsed && parent && parsed.authority === authorityOf(parent, getAppDid) && samePlacement(parsed.space, parent.space)
                ? parent
                : null;

        if (!hostedParent) {
            const remote = this.deps.getRemoteParentByUri
                ? await this.deps.getRemoteParentByUri(originAppId, reply.parent.uri)
                : null;
            if (!remote) {
                throw new NotFoundError('Parent post not found');
            }
            if (remote.inSpace) {
                throw new ValidationError('Hosted replies can only target a flat public remote prompt, not a remote space record');
            }
            if (remote.kind !== 'prompt') {
                throw new ValidationError('Hosted replies can only target a remote prompt, not a remote reply');
            }
            if (reply.parent.cid !== remote.cid) {
                throw new ReplyCidMismatchError("reply.parent.cid doesn't match the parent post's CID");
            }
            if (reply.root.uri !== remote.uri) {
                throw new ValidationError("reply.root must name the thread's root post");
            }
            if (reply.root.cid !== remote.cid) {
                throw new ReplyCidMismatchError("reply.root.cid doesn't match the root post's CID");
            }
            if (rootAuthorId !== undefined && !rootAuthorId.trim()) {
                throw new ValidationError('rootAuthorId must not be blank');
            }
            const resolvedRootAuthorId = rootAuthorId ?? remote.repoDid;
            return {
                participants: Array.from(new Set([resolvedRootAuthorId, authorId])),
                rootAuthorId: resolvedRootAuthorId,
                remoteParent: true,
            };
        }

        if (reply.parent.cid !== hostedParent.cid) {
            throw new ReplyCidMismatchError("reply.parent.cid doesn't match the parent post's CID");
        }
        const threadRoot =
            hostedParent.kind === 'prompt'
                ? { uri: postUriOf(hostedParent, getAppDid), cid: hostedParent.cid }
                : hostedParent.reply?.root;
        if (!threadRoot) throw new Error('Invariant: reply parent is missing its reply.root StrongRef');
        // A reply recorded before 2026-11-24 holds its root in the alpha-era
        // space form; the caller's must be in the current one.
        if (reply.root.uri !== normalizeAtUri(threadRoot.uri)) {
            throw new ValidationError("reply.root must name the thread's root post");
        }
        if (reply.root.cid !== threadRoot.cid) {
            throw new ReplyCidMismatchError("reply.root.cid doesn't match the root post's CID");
        }
        const space = hostedParent.space;
        const authority = hostedParent.authority;

        if (hostedParent.kind === 'prompt') {
            if (rootAuthorId !== undefined && rootAuthorId !== hostedParent.authorId) {
                throw new ValidationError("rootAuthorId doesn't match the hosted parent's author");
            }
            // Top-level reply: the audience answers the call. Deduped so a
            // creator replying to their own prompt collapses to a single id.
            // The prompt is the thread root, so its author is the recipient.
            return {
                participants: Array.from(new Set([hostedParent.authorId, authorId])),
                rootAuthorId: hostedParent.authorId,
                ...(space ? { space } : {}),
                ...(authority !== undefined ? { authority } : {}),
            };
        }

        // Reply to a reply: participant-only. Inherit the established pair AND
        // the root-author facet from the parent branch.
        const participants = hostedParent.threadParticipants ?? [hostedParent.authorId];
        if (!participants.includes(authorId)) {
            throw new ForbiddenError('Only the thread participants can reply here');
        }
        // The record schema requires `rootAuthorId` on every reply, so a reply
        // parent read back through `getPostById` always carries it. Assert the
        // invariant at this type boundary rather than substitute a wrong id.
        if (hostedParent.rootAuthorId === undefined) {
            throw new Error('Invariant: reply parent is missing its rootAuthorId facet');
        }
        if (rootAuthorId !== undefined && rootAuthorId !== hostedParent.rootAuthorId) {
            throw new ValidationError("rootAuthorId doesn't match the thread's root author");
        }
        return {
            participants,
            rootAuthorId: hostedParent.rootAuthorId,
            ...(space ? { space } : {}),
            ...(authority !== undefined ? { authority } : {}),
        };
    }

    /**
     * Fetch a single hydrated post view, scoped to `originAppId`. Returns null
     * when the post is missing or owned by a different origin app.
     */
    async getPostView(
        originAppId: string,
        id: string,
        viewerUid: string | null,
    ): Promise<AudioPostView | null> {
        const record = await this.deps.getPostById(originAppId, id);
        if (!record) return null;
        const [view] = await this.hydrateAudioPosts([record], viewerUid);
        return view ?? null;
    }

    /**
     * Fetch a single hydrated post view by its canonical AT URI, scoped to
     * `originAppId`. Verifies the parsed authority and space placement match the
     * stored record so a colliding rkey under another DID returns null.
     */
    async getPostViewByUri(
        originAppId: string,
        uri: string,
        viewerUid: string | null,
    ): Promise<AudioPostView | null> {
        const parsed = parsePostUri(uri);
        if (!parsed) return null;
        const record = await this.deps.getPostById(originAppId, parsed.id);
        if (
            !record ||
            parsed.authority !== authorityOf(record, (id) => this.deps.getAppDid(id)) ||
            !samePlacement(parsed.space, record.space)
        ) {
            return null;
        }
        const [view] = await this.hydrateAudioPosts([record], viewerUid);
        return view ?? null;
    }

    /**
     * Several hydrated post views, scoped to `originAppId`, in the order the
     * ids were asked for. An id that is missing, deleted, or owned by another
     * origin app is left out; a repeated id is returned once. One storage read
     * and one hydration round, however many ids.
     */
    async getPostViews(
        originAppId: string,
        ids: string[],
        viewerUid: string | null,
    ): Promise<AudioPostView[]> {
        const wanted = [...new Set(ids)];
        if (wanted.length === 0) return [];
        const found = new Map((await this.deps.getPostsByIds(originAppId, wanted)).map((r) => [r.id, r]));
        const records = wanted
            .map((id) => found.get(id))
            .filter((r): r is AudioPostRecord => r !== undefined);
        return this.hydrateAudioPosts(records, viewerUid);
    }

    /** List the author's posts (origin-app-scoped), hydrated. */
    async getPostsForAuthor(
        originAppId: string,
        authorId: string,
        viewerUid: string | null,
        options?: AudioPostQueryOptions,
    ): Promise<AudioPostView[]> {
        const records = await this.deps.queryByAuthor(originAppId, authorId, options);
        return this.hydrateAudioPosts(records, viewerUid);
    }

    /**
     * List replies whose thread ROOT was authored by `rootAuthorId`
     * (origin-app-scoped), hydrated, reverse-chronological. The storage
     * primitive a caller BFF composes into a "replies to me" / inbox feed —
     * Antiphony itself stays product-agnostic.
     */
    async getRepliesByRootAuthor(
        originAppId: string,
        rootAuthorId: string,
        viewerUid: string | null,
        options?: AudioPostQueryOptions,
    ): Promise<AudioPostView[]> {
        const records = await this.deps.queryByRootAuthor(originAppId, rootAuthorId, options);
        return this.hydrateAudioPosts(records, viewerUid);
    }

    /** List replies to a post (origin-app-scoped), hydrated in thread order. */
    async getReplies(
        originAppId: string,
        parentUri: string,
        viewerUid: string | null,
        options?: AudioPostThreadOptions,
    ): Promise<AudioPostView[]> {
        const records = await this.deps.queryReplies(originAppId, parentUri, options);
        return this.hydrateAudioPosts(records, viewerUid);
    }

    /**
     * Fetch a flat (public, non-space) post record by id for unauthenticated or
     * ATProto inter-service XRPC reads. Callers hydrate via `hydratePublicPost`
     * after ensuring the owning tenant's DID pin is loaded.
     */
    async getPublicPostRecord(id: string): Promise<AudioPostRecord | null> {
        const record = await this.deps.getPublicPostById(id);
        if (!record || record.space) return null;
        return record;
    }

    /** Hydrate a flat (public) post record as an anonymous viewer. */
    async hydratePublicPost(record: AudioPostRecord): Promise<AudioPostView | null> {
        if (record.space) return null;
        const [view] = await this.hydrateAudioPosts([record], null);
        return view ?? null;
    }

    /** List flat (public, non-space) replies to a flat post, hydrated as an anonymous viewer. */
    async getPublicReplies(
        originAppId: string,
        parentUri: string,
        options?: AudioPostThreadOptions,
    ): Promise<AudioPostView[]> {
        const records = (await this.deps.queryPublicReplies(originAppId, parentUri, options)).filter(
            (r) => !r.space,
        );
        return this.hydrateAudioPosts(records, null);
    }

    /**
     * Batched hydration (records → views). Loads transcript enrichments in ONE
     * round (N+1 ban), then assembles per-record views: lifts the transcript,
     * resolves the audio playback URL, and computes viewer state. Author identity is NOT
     * hydrated — the view carries opaque `authorId`/`authorDid` refs and the
     * caller BFF joins on them (see specs/core-surface.md).
     */
    async hydrateAudioPosts(
        records: AudioPostRecord[],
        viewerUid: string | null,
    ): Promise<AudioPostView[]> {
        if (records.length === 0) return [];

        // Resolve authority per-record: a hydration batch can span tenants, and
        // each record's uri is keyed on its own authority (or its tenant's app DID).
        const subjects = records.map((r) => ({
            originAppId: r.originAppId,
            uri: postUriOf(r, (id) => this.deps.getAppDid(id)),
        }));

        const [transcriptMap, assessmentMap] = await Promise.all([
            this.deps.getTranscriptsBySubjectUris(subjects),
            this.deps.getAssessmentsBySubjectUris
                ? this.deps.getAssessmentsBySubjectUris(subjects)
                : Promise.resolve(new Map<string, AssessmentEnrichmentRecord>()),
        ]);

        return Promise.all(
            records.map((record) =>
                this.hydrateOne(record, transcriptMap, assessmentMap, viewerUid),
            ),
        );
    }

    private async hydrateOne(
        record: AudioPostRecord,
        transcriptMap: Map<string, TranscriptEnrichmentRecord>,
        assessmentMap: Map<string, AssessmentEnrichmentRecord>,
        viewerUid: string | null,
    ): Promise<AudioPostView> {
        const uri = postUriOf(record, (id) => this.deps.getAppDid(id));

        // --- Hydrated audio embed (playback URL + lifted transcript) ---
        // Guard the nested audio ref defensively: although a parsed record with
        // an `embed` always carries `audio.ref.$link` (schema-enforced), the
        // hydrator is a read boundary that may see records from other code paths.
        const embedRecord = record.embed;
        let embed: AudioEmbedView | undefined;
        if (embedRecord?.audio?.ref?.$link) {
            // Playback, duration and peaks resolve TOGETHER against the
            // processed variant once one exists; the record's own fields stay
            // the immutable originals. Resolving them separately here is what
            // used to leave a processed URL beside the original duration.
            const proc = record.processing;
            const resolved = resolveAudioVariant(
                {
                    blobCid: embedRecord.audio.ref.$link,
                    durationMs: embedRecord.durationMs,
                    waveform: embedRecord.waveform,
                },
                proc,
            );
            const playbackUrl = await this.deps.resolveAudioUrl(
                record.originAppId,
                resolved.blobCid,
                record.space ? { type: record.space.type, skey: record.space.skey } : undefined,
            );
            if (playbackUrl) {
                const assessmentRec =
                    proc?.assess === 'ready' ? assessmentMap.get(uri) : undefined;
                const assessment: AssessmentView | undefined = assessmentRec
                    ? {
                          sets: assessmentRec.sets,
                          answers: assessmentRec.answers,
                          model: assessmentRec.model,
                          createdAt: assessmentRec.createdAt,
                      }
                    : undefined;
                embed = {
                    $type: 'dev.antiphony.embed.audio#view',
                    url: playbackUrl,
                    durationMs: resolved.durationMs,
                    alt: embedRecord.alt,
                    waveform: resolved.waveform,
                    transcript: transcriptMap.get(uri)?.transcript,
                    ...(assessment ? { assessment } : {}),
                    // Surface per-stage processing status (no internal fields)
                    // when the app opted in; absent otherwise.
                    processing: proc ? toProcessingView(proc) : undefined,
                };
            }
        }

        return {
            uri,
            cid: record.cid,
            kind: record.kind,
            // Opaque attribution refs, straight off the record — no profile
            // lookup. The BFF hydrates display identity by joining on authorId.
            authorId: record.authorId,
            authorDid: record.authorDid,
            record: {
                text: record.text,
                title: record.title,
                reply: record.reply,
                langs: record.langs,
                selfLabels: record.selfLabels,
                createdAt: record.createdAt,
            },
            embed,
            viewer: this.computeViewerState(record, viewerUid),
        };
    }

    /**
     * Per-viewer state: authorship + reply gating (§6). A prompt is repliable by
     * any authenticated viewer (audience-policy default); a reply only by its
     * branch participants. Anonymous viewers can't reply to anything.
     */
    private computeViewerState(record: AudioPostRecord, viewerUid: string | null): ViewerState {
        const isAuthor = viewerUid !== null && viewerUid === record.authorId;

        if (viewerUid === null) {
            return { isAuthor, canReply: false, replyDisabledReason: 'unauthenticated' };
        }
        if (record.kind === 'prompt') {
            return { isAuthor, canReply: true };
        }
        const participants = record.threadParticipants ?? [record.authorId];
        return participants.includes(viewerUid)
            ? { isAuthor, canReply: true }
            : { isAuthor, canReply: false, replyDisabledReason: 'not_a_participant' };
    }
}
