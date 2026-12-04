-- ---------------------------------------------------------------------------
-- 0014_migrate_voxpop_origin_app_id.sql
--
-- Antiphony #279 switched tenant authentication from static shared-secret
-- tokens (which mapped to slug `origin_app_id = 'voxpop'`) to ATProto ES256
-- service auth (where `origin_app_id` IS the tenant's verified app DID,
-- `'did:web:did.voxpop.audio'`).
--
-- Existing rows in every tenant-scoped table still carry `'voxpop'`, making
-- all pre-#279 posts, spaces, transcripts, and assessments invisible to
-- authenticated VoxPop calls and breaking `getAppDid(originAppId)` on public
-- reads.
--
-- This migration re-keys `'voxpop'` → `'did:web:did.voxpop.audio'` across all
-- tenant-scoped tables. Composite foreign keys referencing `spaces` and
-- `tenant_dids` are dropped and re-added within the migration transaction so
-- parent and child tables can be updated together. Any pre-existing row
-- already written under `'did:web:did.voxpop.audio'` wins on composite-key
-- conflicts so the migration is safe to apply after #279 has served traffic.
-- ---------------------------------------------------------------------------

-- Drop composite FKs that pin `origin_app_id` across `posts`, `spaces`, and `tenant_dids`.
alter table posts drop constraint posts_space_exists;
alter table posts drop constraint posts_authority_registered;
alter table spaces drop constraint spaces_authority_registered;

-- 1. tenant_dids (PK is `did` alone, so updating `origin_app_id` cannot collide)
update tenant_dids
   set origin_app_id = 'did:web:did.voxpop.audio'
 where origin_app_id = 'voxpop';

-- 2. spaces (PK is `(origin_app_id, authority, space_type, skey)`)
delete from spaces old
 where old.origin_app_id = 'voxpop'
   and exists (
       select 1 from spaces cur
        where cur.origin_app_id = 'did:web:did.voxpop.audio'
          and cur.authority = old.authority
          and cur.space_type = old.space_type
          and cur.skey = old.skey
   );

update spaces
   set origin_app_id = 'did:web:did.voxpop.audio'
 where origin_app_id = 'voxpop';

-- 3. posts (PK is `id` alone, so updating `origin_app_id` cannot collide)
update posts
   set origin_app_id = 'did:web:did.voxpop.audio'
 where origin_app_id = 'voxpop';

-- 4. deleted_posts (PK is `(origin_app_id, post_id)`)
delete from deleted_posts old
 where old.origin_app_id = 'voxpop'
   and exists (
       select 1 from deleted_posts cur
        where cur.origin_app_id = 'did:web:did.voxpop.audio'
          and cur.post_id = old.post_id
   );

update deleted_posts
   set origin_app_id = 'did:web:did.voxpop.audio'
 where origin_app_id = 'voxpop';

-- 5. blob_deletions (PK is `(origin_app_id, cid)`)
delete from blob_deletions old
 where old.origin_app_id = 'voxpop'
   and exists (
       select 1 from blob_deletions cur
        where cur.origin_app_id = 'did:web:did.voxpop.audio'
          and cur.cid = old.cid
   );

update blob_deletions
   set origin_app_id = 'did:web:did.voxpop.audio'
 where origin_app_id = 'voxpop';

-- 6. remote_posts (PK is `(origin_app_id, uri)`)
delete from remote_posts old
 where old.origin_app_id = 'voxpop'
   and exists (
       select 1 from remote_posts cur
        where cur.origin_app_id = 'did:web:did.voxpop.audio'
          and cur.uri = old.uri
   );

update remote_posts
   set origin_app_id = 'did:web:did.voxpop.audio'
 where origin_app_id = 'voxpop';

-- 7. deleted_remote_posts (PK is `(origin_app_id, uri)`)
delete from deleted_remote_posts old
 where old.origin_app_id = 'voxpop'
   and exists (
       select 1 from deleted_remote_posts cur
        where cur.origin_app_id = 'did:web:did.voxpop.audio'
          and cur.uri = old.uri
   );

update deleted_remote_posts
   set origin_app_id = 'did:web:did.voxpop.audio'
 where origin_app_id = 'voxpop';

-- 8. audio_transcripts (unique on `(origin_app_id, subject_uri)`)
delete from audio_transcripts old
 where old.origin_app_id = 'voxpop'
   and exists (
       select 1 from audio_transcripts cur
        where cur.origin_app_id = 'did:web:did.voxpop.audio'
          and cur.subject_uri = old.subject_uri
   );

update audio_transcripts
   set origin_app_id = 'did:web:did.voxpop.audio'
 where origin_app_id = 'voxpop';

-- 9. audio_assessments (unique on `(origin_app_id, subject_uri)`)
delete from audio_assessments old
 where old.origin_app_id = 'voxpop'
   and exists (
       select 1 from audio_assessments cur
        where cur.origin_app_id = 'did:web:did.voxpop.audio'
          and cur.subject_uri = old.subject_uri
   );

update audio_assessments
   set origin_app_id = 'did:web:did.voxpop.audio'
 where origin_app_id = 'voxpop';

-- Re-establish the composite FKs from 0005_authority.sql.
alter table spaces
    add constraint spaces_authority_registered
        foreign key (authority_did, origin_app_id)
        references tenant_dids (did, origin_app_id);

alter table posts
    add constraint posts_space_exists
        foreign key (origin_app_id, space_authority, space_type, skey)
        references spaces (origin_app_id, authority, space_type, skey);

alter table posts
    add constraint posts_authority_registered
        foreign key (authority, origin_app_id)
        references tenant_dids (did, origin_app_id);
