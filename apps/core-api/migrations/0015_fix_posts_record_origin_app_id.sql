-- ---------------------------------------------------------------------------
-- 0015_fix_posts_record_origin_app_id.sql
--
-- Migration 0014 updated the `posts.origin_app_id` column from `'voxpop'` to
-- `'did:web:did.voxpop.audio'`, but `posts.record` (JSONB) also stores a copy
-- of `originAppId` that `hydrateRow` reads back (`SELECT record, processing,
-- lease_until FROM posts`). When `record ->> 'originAppId'` stayed `'voxpop'`,
-- `hydrateAudioPosts` passed `'voxpop'` to `getAppDid()`, throwing
-- `tenant identifier is not a valid DID: "voxpop"` (500 InternalServerError)
-- on every read of a pre-#279 post.
--
-- Sync `record.originAppId` to match the authoritative `posts.origin_app_id`
-- column wherever they differ. `originAppId` is a storage-layer field (not
-- part of the ATProto record CID), so updating it does not invalidate `cid`.
-- ---------------------------------------------------------------------------

update posts
   set record = jsonb_set(record, '{originAppId}', to_jsonb(origin_app_id), true)
 where record ->> 'originAppId' is distinct from origin_app_id;
