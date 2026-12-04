-- Registered applications (tenants), identified by their AT Protocol DID.
-- Applications self-register via POST /xrpc/dev.antiphony.tenant.register
-- authenticated with an ATProto inter-service JWT (gated by ANTIPHONY_ALLOWED_APP_DIDS).

CREATE TABLE IF NOT EXISTS tenants (
    did          TEXT PRIMARY KEY,
    display_name TEXT,
    webhook_url  TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
