import { z } from 'zod';
import { AudioEmbedSchema, ReplyRefSchema } from './types/audio';
import { BlobRefSchema } from './types/blob';
import { ProcessingClassSchema, ProcessingRequestSchema } from './types/processing';
import { RepliesPolicySchema } from './types/deletion';
import { ScopedSpaceKeySchema, SpaceAuthorSchema, SpaceKeySchema, SpacePolicySchema } from './types/spaces';
import { DidStringSchema, TenantDidRoleSchema, TenantDidViewSchema } from './types/dids';
import { httpsUrl } from './types/url';

/**
 * Create-request codec for the canonical Antiphony `dev.antiphony.audio.post`
 * model. The audio is uploaded first (signed-URL flow); the request references
 * it as the embed. `reply` presence makes the new post a reply; absence makes
 * it a prompt. `originAppId`/`authorId`/`kind` are stamped server-side, not sent.
 */
export const CreateAudioPostRequestSchema = z.object({
  /** User-authored text; may be empty for pure-audio posts. */
  text: z.string().max(3000).default(''),
  /** Optional headline (prompt feature). */
  title: z.string().max(3000).optional(),
  /** The uploaded audio attachment. */
  embed: AudioEmbedSchema.optional(),
  /** Present ⇒ this is a reply (StrongRef root + parent). */
  reply: ReplyRefSchema.optional(),
  /**
   * Optional tenant-asserted opaque author id for the thread root when replying
   * to a registered remote prompt (whose record has no hosted `authorId`).
   * Populates `root_author_id` so `listPosts?rootAuthor=` and branch reply
   * gating work as for hosted prompts. Defaults to the remote post's `repoDid`
   * when omitted. Refused on prompts or when it disagrees with a hosted
   * parent's root author.
   */
  rootAuthorId: z.string().min(1).max(512).optional(),
  /** BCP-47 language tags. */
  langs: z.array(z.string().max(35)).max(3).optional(),
  /** Author self-label values (content warnings). */
  selfLabels: z.array(z.string().max(128)).max(10).optional(),
  /**
   * Opt-in audio processing for this post's audio (denoise / trim /
   * transcribe / waveform). All default off. Stages the deployment can't
   * provide come back marked `skipped` on the view rather than failing the
   * create. A multi-stage request runs denoise → trim → (transcribe,
   * waveform); request stages individually to override that order. See
   * `types/processing.ts`.
   */
  processing: ProcessingRequestSchema.optional(),
  /**
   * The space to create this post in (specs/spaces.md). It must exist for the
   * calling tenant (`dev.antiphony.space.putSpace`), and the audio must have
   * been uploaded into the same space. A reply to a post in a space is always
   * created in that space: name it or omit it, but naming another is refused.
   * A reply to a flat post may name a space. Absent ⇒ a flat, public post (or,
   * for a reply, its parent's space).
   */
  space: SpaceKeySchema.optional(),
  /**
   * Whose DID is the author segment of a post in a space
   * (specs/audio-service-and-groups.md G5). `authority` (the default when
   * absent; optional rather than defaulted, so the request type stays
   * optional for clients that build it): the
   * space authority's DID, for what a publisher keeps or an app generates.
   * `actor`: the acting actor's DID (`X-Antiphony-Acting-Actor-Did`, which
   * must be a valid DID), for a member's own record. Only a post in a space has
   * an author segment, so `actor` on a flat post is refused.
   */
  spaceAuthor: SpaceAuthorSchema.optional(),
  /**
   * The post's `at://` authority, when it isn't the app's own DID: a DID the
   * app registered (`dev.antiphony.tenant.registerDid`), such as a group's
   * (specs/did-plc-and-multi-did-tenancy.md §3). A named `space` must exist under
   * the same authority. A reply always has its parent's authority: omit it, or
   * name the same one. Sealed into the URI.
   */
  authority: DidStringSchema.optional(),
})
  // A reply is a caption on someone else's prompt — it carries no title.
  .refine((d) => !(d.reply && d.title), {
    message: 'Replies cannot have a title',
    path: ['title'],
  })
  .refine((d) => !(!d.reply && d.rootAuthorId !== undefined), {
    message: 'rootAuthorId is only valid on replies',
    path: ['rootAuthorId'],
  })
  .refine((d) => d.rootAuthorId === undefined || d.rootAuthorId.trim().length > 0, {
    message: 'rootAuthorId must not be blank',
    path: ['rootAuthorId'],
  })
  // Reject completely empty posts: require text or an audio embed.
  .refine((d) => d.text.trim().length > 0 || !!d.embed, {
    message: 'Post must have text or an audio embed',
    path: ['text'],
  });
export type CreateAudioPostRequest = z.infer<typeof CreateAudioPostRequestSchema>;

/**
 * Reprocess-request codec for the canonical Antiphony `dev.antiphony.audio.post`
 * model (`dev.antiphony.audio.reprocessPost`). **Processing opt-in is the ONLY
 * thing this procedure may change** — it re-triggers async audio enrichment
 * (transcribe / denoise) on an existing post. No lexicon fields are editable
 * here: those feed the record CID (its content address / identity), so a
 * content edit would mint a different record. Processing state is
 * storage-layer, so this changes no CID. See `types/processing.ts`.
 */
export const PatchAudioPostRequestSchema = z.object({
  /** Opt-in audio processing to (re)run for this post's audio. Required — a
   *  reprocess call with no processing request is a no-op and rejected as invalid. */
  processing: ProcessingRequestSchema,
});
export type PatchAudioPostRequest = z.infer<typeof PatchAudioPostRequestSchema>;

/**
 * `dev.antiphony.space.putSpace` — create or replace a space's policies.
 * The space's authority is always the calling tenant's own DID. Replacement,
 * not a merge: an omitted policy is reset to the protocol default
 * (`member-list`), so the same request always leaves the same space.
 */
export const PutSpaceRequestSchema = z.object({
  readPolicy: SpacePolicySchema.default('member-list'),
  writePolicy: SpacePolicySchema.default('member-list'),
  /**
   * Where `checkUserAccess` is called for `managing-app` policies, for apps
   * other than the tenant. Not needed while the tenant is the only reader.
   */
  managingAppEndpoint: httpsUrl().optional(),
});
export type PutSpaceRequest = z.infer<typeof PutSpaceRequestSchema>;

/** `dev.antiphony.space.putSpace`: XRPC procedure input (carries space key in body). */
export const PutSpaceXrpcRequestSchema = PutSpaceRequestSchema.extend(ScopedSpaceKeySchema.shape);
export type PutSpaceXrpcRequest = z.infer<typeof PutSpaceXrpcRequestSchema>;

/** `dev.antiphony.space.deleteSpace`: XRPC procedure input (carries space key in body). */
export const DeleteSpaceXrpcRequestSchema = ScopedSpaceKeySchema;
export type DeleteSpaceXrpcRequest = z.infer<typeof DeleteSpaceXrpcRequestSchema>;

/**
 * `POST /api/v1/authors/{authorId}/erase` — account erasure. Deletes every post
 * the author wrote, applying `replies` to the subtrees below them, up to `limit`
 * posts per call. The author's own posts are always deleted: `replies` governs
 * other people's replies below them (specs/deletion.md § 4.2).
 */
export const EraseAuthorRequestSchema = z.object({
  replies: RepliesPolicySchema.default('delete'),
  limit: z.number().int().min(1).max(200).default(100),
});
export type EraseAuthorRequest = z.infer<typeof EraseAuthorRequestSchema>;

/** `dev.antiphony.audio.eraseAuthor`: XRPC procedure input (carries `authorId` in the body). */
export const EraseAuthorXrpcRequestSchema = EraseAuthorRequestSchema.extend({
  authorId: z.string().min(1).max(512),
});
export type EraseAuthorXrpcRequest = z.infer<typeof EraseAuthorXrpcRequestSchema>;

/**
 * The classes one stage can be served in, `premium` before `standard`
 * (specs/processing-classes.md § 4).
 */
const ClassesServedSchema = z.array(ProcessingClassSchema).max(2);

/**
 * `dev.antiphony.server.describeServer#processingClassesServed`: per stage, the
 * classes the deployment's default provider configuration serves. A stage the
 * deployment cannot run is absent.
 */
export const ProcessingClassesServedSchema = z.object({
  denoise: ClassesServedSchema.optional(),
  trim: ClassesServedSchema.optional(),
  transcribe: ClassesServedSchema.optional(),
  waveform: ClassesServedSchema.optional(),
  assess: ClassesServedSchema.optional(),
});
export type ProcessingClassesServed = z.infer<typeof ProcessingClassesServedSchema>;

/** `dev.antiphony.server.describeServer`: public deployment identity. */
export const DescribeServerResultSchema = z.object({
  service: z.string(),
  version: z.string(),
  status: z.enum(['ok']),
  did: DidStringSchema.optional(),
  processing: ProcessingClassesServedSchema.optional(),
});
export type DescribeServerResult = z.infer<typeof DescribeServerResultSchema>;

/** `POST /api/v1/audio/upload` & `dev.antiphony.audio.uploadAudio`: stored blob ref. */
export const UploadAudioResultSchema = z.object({
  blob: BlobRefSchema,
  space: ScopedSpaceKeySchema.optional(),
});
export type UploadAudioResult = z.infer<typeof UploadAudioResultSchema>;

/**
 * `dev.antiphony.tenant.registerDid` — register a DID the calling tenant may
 * write under besides its app DID (specs/did-plc-and-multi-did-tenancy.md §3).
 * The DID's document must name this deployment as its space host; Antiphony
 * checks that before keeping the registration. Repeating the same registration
 * is a no-op.
 */
export const RegisterDidRequestSchema = z.object({
  /** What the DID is to the tenant. Only `group` today. */
  role: TenantDidRoleSchema,
  /** The tenant's own id for the group (a table id, an org id). Opaque to Antiphony. */
  subjectRef: z.string().min(1).max(256).optional(),
});
export type RegisterDidRequest = z.infer<typeof RegisterDidRequestSchema>;

/** `dev.antiphony.tenant.registerDid`: XRPC procedure input (carries `did` in the body). */
export const RegisterDidXrpcRequestSchema = RegisterDidRequestSchema.extend({
  did: DidStringSchema,
});
export type RegisterDidXrpcRequest = z.infer<typeof RegisterDidXrpcRequestSchema>;

/** `dev.antiphony.tenant.unregisterDid`: XRPC procedure input. */
export const UnregisterDidXrpcRequestSchema = z.object({
  did: DidStringSchema,
});
export type UnregisterDidXrpcRequest = z.infer<typeof UnregisterDidXrpcRequestSchema>;

/** `dev.antiphony.tenant.listDids`: XRPC query output. */
export const TenantDidListViewSchema = z.object({
  dids: z.array(TenantDidViewSchema),
  cursor: z.string().optional(),
});
export type TenantDidListView = z.infer<typeof TenantDidListViewSchema>;

