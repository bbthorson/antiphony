import { z } from 'zod';
import { SpacePlacementSchema } from './spaces';
import { DidStringSchema } from './dids';
import { BlobRefSchema } from './blob';
import { TimestampSchema } from './records';
import { ProcessingStateSchema, ProcessingViewSchema } from './processing';
import { httpsUrl } from './url';

/**
 * Antiphony canonical audio-post contract (`dev.antiphony.*`).
 *
 * Mirrors the lexicons in `lexicons/dev/antiphony/`. Key model decisions:
 *  - ONE post collection; `reply` presence discriminates prompt-vs-reply.
 *  - The audio is a standard `embed.audio`; transcript is platform enrichment
 *    (separate record), lifted into the embed *view* at read time.
 *  - "blob" in the lexicon ⇒ a storage ref on the record (`BlobRef`); the view
 *    carries a resolved/signed playback URL.
 *  - Tenancy (`originAppId`) + facets (`authorId`, `orgId`) are storage-layer
 *    indexed fields, NOT part of the public lexicon.
 */

// #region Shared primitives

/**
 * AT Protocol StrongRef — a content-addressed, portable pointer to another
 * record (`com.atproto.repo.strongRef`). Replaces the legacy flat `promptId`.
 */
export const StrongRefSchema = z.object({
    /**
     * `at://…` for a public record, `at:space/…` for one in a space (since the
     * 2026-11-24 Spaces alpha). Light on purpose: records stored before then
     * hold space URIs in the alpha-era `at://{did}/space/…` form and must still
     * parse, so the services check the shape they need (`parsePostUri`).
     */
    uri: z.string().regex(/^at:(\/\/|space\/).+/, 'Must be an at:// or at:space/ URI').max(512),
    cid: z.string().max(128),
});
export type StrongRef = z.infer<typeof StrongRefSchema>;

/**
 * Threading pointers for a reply. `root` = the prompt at the top of the
 * thread; `parent` = the post being directly answered. Presence on a post is
 * the prompt-vs-reply discriminator.
 */
export const ReplyRefSchema = z.object({
    root: StrongRefSchema,
    parent: StrongRefSchema,
});
export type ReplyRef = z.infer<typeof ReplyRefSchema>;


// #endregion

// #region Audio embed (record + view)

/**
 * `dev.antiphony.embed.audio` — STORED shape. Holds the audio blob and its
 * render-independent metadata. Does NOT carry the transcript (that's the
 * enrichment record, lifted into the view).
 */
export const AudioEmbedSchema = z.object({
    $type: z.literal('dev.antiphony.embed.audio'),
    /** The audio bytes as a content-addressed blob ref (`ref.$link` = CID). */
    audio: BlobRefSchema,
    /** Duration in MILLISECONDS (platform-wide unit; not seconds). */
    durationMs: z.number().int().min(0).optional(),
    /** User-authored short description (audio analogue of image alt). NOT the transcript. */
    alt: z.string().max(10000).optional(),
    /** Pre-computed waveform peaks (normalized 0–100) for instant rendering. */
    waveform: z.array(z.number().int().min(0).max(100)).max(1000).optional(),
});
export type AudioEmbed = z.infer<typeof AudioEmbedSchema>;

/** One time-coded word inside a transcript segment. */
export const TranscriptWordSchema = z.object({
    startMs: z.number().int().min(0),
    endMs: z.number().int().min(0),
    text: z.string(),
}).refine((w) => w.endMs >= w.startMs, {
    message: 'endMs must be >= startMs',
    path: ['endMs'],
});
export type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

/**
 * One time-coded transcript segment (the audio analogue of a WebVTT cue).
 * `words` is present only when the provider timed each word.
 */
export const TranscriptSegmentSchema = z.object({
    startMs: z.number().int().min(0),
    endMs: z.number().int().min(0),
    text: z.string(),
    words: z.array(TranscriptWordSchema).optional(),
}).refine((s) => s.endMs >= s.startMs, {
    message: 'endMs must be >= startMs',
    path: ['endMs'],
});
export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;

/**
 * A timed transcript: ordered segments + an optional concatenated rollup for
 * consumers that don't need timing. The shape both the enrichment record and
 * the embed view carry.
 */
export const TimedTranscriptSchema = z.object({
    segments: z.array(TranscriptSegmentSchema),
    text: z.string().optional(),
});
export type TimedTranscript = z.infer<typeof TimedTranscriptSchema>;

/** Identifies one named question set and its version in an assessment. */
export const AssessmentSetRefSchema = z.object({
    name: z.string(),
    version: z.number().int().min(1),
});
export type AssessmentSetRef = z.infer<typeof AssessmentSetRefSchema>;

/** One option and its per-mille probability (0–1000; ATProto data has no floats). */
export const AssessmentOptionSchema = z.object({
    value: z.string(),
    probability: z.number().int().min(0).max(1000),
});
export type AssessmentOption = z.infer<typeof AssessmentOptionSchema>;

/** Probability distribution for one assessment question. */
export const AssessmentAnswerSchema = z.object({
    id: z.string(),
    top: z.string(),
    distribution: z.array(AssessmentOptionSchema),
});
export type AssessmentAnswer = z.infer<typeof AssessmentAnswerSchema>;

/**
 * `dev.antiphony.audio.assessment#view` — read-time assessment view lifted into
 * `AudioEmbedView.assessment` when `processing.assess === 'ready'`.
 */
export const AssessmentViewSchema = z.object({
    sets: z.array(AssessmentSetRefSchema),
    answers: z.array(AssessmentAnswerSchema),
    model: z.string(),
    createdAt: TimestampSchema,
});
export type AssessmentView = z.infer<typeof AssessmentViewSchema>;

/**
 * `dev.antiphony.embed.audio#view` — HYDRATED shape. Carries a resolved,
 * playable URL (a signed Storage URL in the centralized deployment) and the
 * transcript lifted from the enrichment record at read time.
 */
export const AudioEmbedViewSchema = z.object({
    $type: z.literal('dev.antiphony.embed.audio#view'),
    /**
     * `url`, `durationMs` and `waveform` are RESOLVED, not copied: once
     * processing has produced an audio variant they describe that variant
     * rather than the bytes the client uploaded. They always agree with one
     * another — a duration and a set of peaks are only meaningful against the
     * audio `url` actually points at.
     *
     * A client that stored `durationMs` at upload time should therefore expect
     * it to change (trim removes leading/trailing silence), and should render
     * these three as a set rather than caching them independently. The record's
     * originals are immutable and unaffected; this is a read-time resolution.
     *
     * Restricted to `http:`/`https:` (`httpsUrl()`), not any URL `new URL()`
     * will parse. This is the value clients hand to `<audio src>`, so a
     * `javascript:` or `data:` URL reaching one is stored XSS — and a bare
     * `.url()` accepts both. See `types/url.ts`.
     */
    url: httpsUrl(),
    durationMs: z.number().int().min(0).optional(),
    // `alt` is copied from the stored embed; keep the same bounds so a view can
    // never carry a larger payload than the record allows.
    alt: z.string().max(10000).optional(),
    waveform: z.array(z.number().int().min(0).max(100)).max(1000).optional(),
    /** Lifted from the transcript enrichment record; absent until transcription completes. */
    transcript: TimedTranscriptSchema.optional(),
    /** Lifted from the assessment enrichment record when `processing.assess === 'ready'`. */
    assessment: AssessmentViewSchema.optional(),
    /**
     * Per-stage audio-processing status (denoise / trim / transcribe /
     * waveform / assess), when the app opted into processing. Absent otherwise. A
     * `pending` stage means the client should poll (or re-render) for the
     * result — including a stage that returns to `pending` after having been
     * `ready`, which is how a recompute surfaces. Once a byte-mutating stage
     * completes, `url`/`durationMs`/`waveform` above already resolve to the
     * processed audio variant. See `types/processing.ts`.
     */
    processing: ProcessingViewSchema.optional(),
});
export type AudioEmbedView = z.infer<typeof AudioEmbedViewSchema>;

// #endregion

// #region Canonical post record (stored)

/**
 * `dev.antiphony.audio.post` — the single canonical content record, as stored.
 *
 * = the lexicon fields (`text`, `title?`, `embed?`, `reply?`, `langs?`,
 * `selfLabels?`, `createdAt`) PLUS storage-layer indexed fields that are NOT
 * in the public lexicon (`id`, `originAppId`, `authorId`, `authorDid?`,
 * `orgId?`, `kind`). `kind` is denormalized from `reply` presence at write
 * time so "list an author's prompts" is a cheap composite-index query.
 */
/** Denormalized from `reply` presence: `reply` set ⇒ 'reply', else 'prompt'. */
export const PostKindSchema = z.enum(['prompt', 'reply']);
export type PostKind = z.infer<typeof PostKindSchema>;

export const AudioPostRecordSchema = z.object({
    /** Storage id (rkey/doc id). */
    id: z.string(),
    /**
     * Content CID of the canonical lexicon record (CIDv1, dag-cbor, sha2-256
     * — the AT Protocol record-CID rule). Computed at write time over the
     * lexicon projection (public fields only, NOT the storage/tenancy fields
     * below), so StrongRefs built from it are verifiable content addresses.
     */
    cid: z.string(),

    // --- Tenancy + facets (storage-indexed; NOT in the lexicon) ---
    /** Origin app that created this record — the multi-tenant isolation key. */
    originAppId: z.string(),
    /** Authoring user. A queryable facet, not the tenancy boundary. */
    authorId: z.string(),
    /** Optional AT Protocol identity of the author (facet). */
    authorDid: z.string().optional(),
    /** Optional org context (facet). */
    orgId: z.string().nullable().optional(),
    /** Denormalized from `reply` presence: `reply` set ⇒ 'reply', else 'prompt'. */
    kind: PostKindSchema,
    /**
     * Branch participant pair (author ids) for reply gating — the parties to a
     * reply's sub-thread: the creator (thread-root author) + the responder who
     * opened the branch. Set on replies (deduped, 1–2 ids); absent on prompts
     * (a prompt's repliers are the app's audience policy, not a fixed pair).
     * Inherited down the branch so reply gating is an O(1) field check, never a
     * thread walk.
     */
    threadParticipants: z.array(z.string()).optional(),
    /**
     * Author of this reply's thread ROOT (the prompt) — the reply's recipient,
     * the person whose "replies to me" feed it lands in. Denormalized at write
     * time so "replies whose root author is X" is a cheap composite-index query
     * (see `queryByRootAuthor`). Set on replies (`kind === 'reply'`); absent on
     * prompts. Storage-layer facet, NOT in the public lexicon or the record CID.
     */
    rootAuthorId: z.string().optional(),
    /**
     * Async audio-processing state (transcribe / denoise), present iff the app
     * opted into processing on create. Mutated by the processing worker after
     * the post is created — storage-layer, NOT in the lexicon or the record
     * CID. See `types/processing.ts`.
     */
    processing: ProcessingStateSchema.optional(),
    /**
     * The post's space, when it has one (see `SpacePlacementSchema`). A reply
     * to a post in a space shares that space; a reply to a flat post may be in
     * one. Storage-layer, NOT in the lexicon or
     * the record CID.
     */
    space: SpacePlacementSchema.optional(),
    /**
     * The post's `at://` authority when it isn't the tenant's app DID: a DID the
     * tenant registered, such as a group's (specs/did-plc-and-multi-did-tenancy.md
     * §3). Absent ⇒ the app DID. A reply always has its parent's. Storage-layer,
     * NOT in the lexicon or the record CID: like placement, it is location, and
     * fixed at creation because replies seal it into their StrongRefs.
     */
    authority: DidStringSchema.optional(),

    // --- Lexicon fields (public contract) ---
    /** User-authored text (bsky-semantic). May be empty for pure-audio posts. NEVER the transcript. */
    text: z.string().max(3000),
    /** Optional headline; a prompt feature, not the discriminator. */
    title: z.string().max(3000).optional(),
    /** Audio (or other) attachment. Audio posts carry an `AudioEmbed`. */
    embed: AudioEmbedSchema.optional(),
    /** Present iff this post is a reply (StrongRef root + parent). */
    reply: ReplyRefSchema.optional(),
    /** BCP-47 language tags for the text. */
    langs: z.array(z.string()).max(3).optional(),
    /** Author-applied self-label values (content warnings). Simplified from the
     *  lexicon's `com.atproto.label.defs#selfLabels` to the bare value strings. */
    selfLabels: z.array(z.string()).optional(),
    createdAt: TimestampSchema,
}).refine(
    // `kind` is denormalized from `reply` presence at write time; enforce the
    // invariant so an inconsistent record can't be written or read silently.
    // A reply has `reply`, no `title`, and a stamped `rootAuthorId` (its
    // recipient facet); a prompt has none of those.
    (r) =>
        r.kind === 'reply'
            ? !!r.reply && r.title === undefined && r.rootAuthorId !== undefined
            : !r.reply && r.rootAuthorId === undefined,
    {
        message:
            "kind must match reply presence: 'reply' ⇒ reply set, no title, rootAuthorId set; 'prompt' ⇒ no reply, no rootAuthorId",
        path: ['kind'],
    },
);
export type AudioPostRecord = z.infer<typeof AudioPostRecordSchema>;

/**
 * `dev.antiphony.audio.transcript` — platform-enrichment record. Stored in the
 * Antiphony enrichment namespace, referencing the post by StrongRef. Lifted
 * into `AudioEmbedView.transcript` during hydration; never on the post.
 */
export const TranscriptEnrichmentRecordSchema = z.object({
    id: z.string(),
    /** The post whose audio this transcribes. */
    subject: StrongRefSchema,
    transcript: TimedTranscriptSchema,
    /** BCP-47 language tag of the transcript. */
    lang: z.string().optional(),
    /** Model/provider provenance (the generator is a pluggable port). */
    model: z.string().optional(),
    /**
     * True when vocabulary hints were sent to the provider and it used them
     * (specs/transcript-hints-and-corrections.md § 2.3). Provenance: a
     * transcript that echoes a hint, or spells a word oddly, can be traced to
     * them. Absent means none were sent, or the provider has no way to use them.
     */
    hinted: z.boolean().optional(),
    createdAt: TimestampSchema,
});
export type TranscriptEnrichmentRecord = z.infer<typeof TranscriptEnrichmentRecordSchema>;

/**
 * `dev.antiphony.audio.assessment` — platform-enrichment record. Stored in the
 * Antiphony enrichment namespace, referencing the post by StrongRef. Lifted
 * into `AudioEmbedView.assessment` during hydration; never on the post.
 */
export const AssessmentEnrichmentRecordSchema = z.object({
    id: z.string(),
    /** The post this assessment evaluates. */
    subject: StrongRefSchema,
    sets: z.array(AssessmentSetRefSchema),
    answers: z.array(AssessmentAnswerSchema),
    /** Model/provider provenance (e.g. `@cf/cloudflare/clef-flash`). */
    model: z.string(),
    createdAt: TimestampSchema,
});
export type AssessmentEnrichmentRecord = z.infer<typeof AssessmentEnrichmentRecordSchema>;

/**
 * `dev.antiphony.actor.profile` — portable actor-profile record shape.
 *
 * Lexicon-only: the core never stores, serves, or CRUDs this record — the
 * caller BFF is the sole authority for profile data. The schema stays in
 * `@phonicfactory/antiphony-shared` so a federating/exporting deployment has a well-known
 * shape to project a BFF-owned profile into (see specs/core-bff-boundary.md,
 * "actor.profile lexicon", resolved 2026-07-03).
 */
export const ActorProfileRecordSchema = z.object({
    handle: z.string().min(3).max(20).optional(),
    usageIntent: z.string().max(100).optional(),
    /**
     * Feed URL, restricted to `http:`/`https:` for the same reason
     * `AudioEmbedView.url` is: an app renders this as an `<a href>`, and a bare
     * `.url()` would let a `javascript:` URL through. A feed is a fetchable web
     * document, so no legitimate value loses anything to the restriction.
     */
    rssFeed: httpsUrl().optional(),
});
export type ActorProfileRecord = z.infer<typeof ActorProfileRecordSchema>;

// #endregion

// #region Hydrated post view (record + viewer state)

/**
 * Per-viewer relationship to a post, computed from the caller's auth (the
 * bsky `#viewerState` pattern). Lives on the VIEW, never the record. Starts
 * minimal; like/seen are added when those features exist.
 */
export const ViewerStateSchema = z.object({
    /** True when the authenticated caller authored this post. */
    isAuthor: z.boolean().default(false),
    /**
     * Whether the caller may reply to this post (reply gating, §6). A prompt is
     * repliable by any authenticated viewer (the app's audience-policy default);
     * a reply only by its branch participants (`{ creator, branch responder }`).
     */
    canReply: z.boolean().default(false),
    /** Why `canReply` is false, when it is (omitted when the caller can reply). */
    replyDisabledReason: z.enum(['unauthenticated', 'not_a_participant']).optional(),
});
export type ViewerState = z.infer<typeof ViewerStateSchema>;

/**
 * The public, hydrated lexicon fields of a post (no storage/tenancy fields,
 * no stored embed — the embed comes hydrated on the view).
 */
export const PostRecordPublicSchema = z.object({
    // `text`, `title` and `langs` keep the record's bounds, for the same reason
    // `AudioEmbedViewSchema.alt` does: a view must never be able to carry a
    // larger payload than the record it projects. The write path already
    // enforces these, so no stored post can exceed them — stating them here
    // keeps the published contract honest rather than adding a new constraint.
    text: z.string().max(3000),
    title: z.string().max(3000).optional(),
    reply: ReplyRefSchema.optional(),
    langs: z.array(z.string()).max(3).optional(),
    selfLabels: z.array(z.string()).optional(),
    createdAt: TimestampSchema,
});
export type PostRecordPublic = z.infer<typeof PostRecordPublicSchema>;

/**
 * `AudioPostView` — the hydrated, client-facing shape (the bsky `postView`
 * analogue): record content + opaque author references + hydrated embed +
 * per-viewer state. Produced by the (batched) hydrator; the default/public
 * view, with owner-extra arriving via `viewer` + separate authed endpoints,
 * not fat records.
 *
 * Author identity is carried as **opaque references**, never a hydrated
 * profile: `authorId` is the app's own user id (attribution facet) and
 * `authorDid` is present only when the caller asserted one. Antiphony holds no
 * user data — the caller BFF hydrates display identity by joining on
 * `authorId` (see specs/core-surface.md, "The author model").
 */
export const AudioPostViewSchema = z.object({
    /** at:// URI (or internal ref) identifying the post. */
    uri: z.string(),
    /** Content CID of the canonical record (see `AudioPostRecordSchema.cid`). */
    cid: z.string(),
    kind: PostKindSchema,
    /** The acting actor's app-scoped id — an opaque attribution ref, not a profile. */
    authorId: z.string(),
    /** The author's app-asserted AT Protocol DID, when the caller provided one. */
    authorDid: z.string().optional(),
    record: PostRecordPublicSchema,
    /** Hydrated audio embed (signed URL + lifted transcript). */
    embed: AudioEmbedViewSchema.optional(),
    viewer: ViewerStateSchema,
});
export type AudioPostView = z.infer<typeof AudioPostViewSchema>;

/** `dev.antiphony.audio.listPosts`: one cursor-paginated page of hosted posts. */
export const PostListViewSchema = z.object({
    posts: z.array(AudioPostViewSchema),
    /** Pass as `cursor` for the next page. Absent on the last page. */
    cursor: z.string().optional(),
});
export type PostListView = z.infer<typeof PostListViewSchema>;

/**
 * The most ids one `dev.antiphony.audio.getPosts` call takes: the same cap as
 * `MAX_REMOTE_POSTS_BATCH` and `app.bsky.feed.getPosts`.
 */
export const MAX_POSTS_BATCH = 25;

/**
 * `dev.antiphony.audio.getPosts` parameters, as the query string parses:
 * `ids` is the parameter repeated (`?ids=…&ids=…`), so a single value arrives
 * as a string and is lifted to a one-item list.
 */
export const GetPostsQuerySchema = z.object({
    ids: z.preprocess(
        (value) => (typeof value === 'string' ? [value] : value),
        z.array(z.string().min(1).max(512)).min(1).max(MAX_POSTS_BATCH),
    ),
});
export type GetPostsQuery = z.infer<typeof GetPostsQuerySchema>;

/**
 * `dev.antiphony.audio.getPosts`: the tenant's hosted posts among the ids
 * asked for, in request order. Each is the view `getPost` returns for the same
 * acting actor. An id that is missing, deleted, or another tenant's is left
 * out; a failed read is an error, never an omission.
 */
export const PostsViewSchema = z.object({
    posts: z.array(AudioPostViewSchema),
});
export type PostsView = z.infer<typeof PostsViewSchema>;

// #endregion
