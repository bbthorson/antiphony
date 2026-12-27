-- Replay protection ledger for AT Protocol inter-service JWTs carrying `jti`
-- (`@bbthorson/atproto-cf-auth/service-auth`'s `PostgresReplayGuard`).
-- Schema matches `POSTGRES_REPLAY_GUARD_SCHEMA` so `createTable: false` can be used.

create table if not exists seen_tokens (
    id         text primary key,
    expires_at bigint not null
);

create index if not exists seen_tokens_expiry on seen_tokens (expires_at);

-- Extend the hourly TTL sweep (`migrations/0001_initial_schema.sql`) to also
-- reclaim expired replay-guard entries after a 60-second grace window,
-- matching `PostgresReplayGuard.sweep({ graceSec: 60 })`.
create or replace function antiphony_sweep_expired(batch_size integer default 5000)
returns table (swept_table text, deleted bigint)
language plpgsql
as $$
declare
    n bigint;
begin
    delete from idempotency_keys
     where id in (
         select id
           from idempotency_keys
          where expires_at < now()
          order by expires_at
          limit batch_size
            for update skip locked
     );
    get diagnostics n = row_count;
    swept_table := 'idempotency_keys';
    deleted := n;
    return next;

    delete from rate_limits
     where key in (
         select key
           from rate_limits
          where expires_at < now()
          order by expires_at
          limit batch_size
            for update skip locked
     );
    get diagnostics n = row_count;
    swept_table := 'rate_limits';
    deleted := n;
    return next;

    delete from seen_tokens
     where id in (
         select id
           from seen_tokens
          where expires_at < floor(extract(epoch from now()))::bigint - 60
          order by expires_at
          limit batch_size
            for update skip locked
     );
    get diagnostics n = row_count;
    swept_table := 'seen_tokens';
    deleted := n;
    return next;
end;
$$;

comment on function antiphony_sweep_expired(integer) is
    'Reclaims expired idempotency keys, rate-limit buckets, and service-auth '
    'replay tokens (seen_tokens). Bounded per call; re-invoke while a returned '
    'count equals batch_size. Pure space reclamation — safe to run late, '
    'partially, or not at all.';
