# Tenant onboarding runbook

**Status:** current, operational. The concrete checklist for connecting a new tenant (an app / BFF) to an Antiphony deployment. See [`service-auth.md`](./service-auth.md) for the JWT auth contract and [`atproto-authority-model.md`](./atproto-authority-model.md) for the app-DID authority model.

## What a tenant is, mechanically

A tenant is identified by its **AT Protocol DID** (`did:web:...` or `did:plc:...`), which is both its authentication identity (`iss` in every service-auth JWT) and its `originAppId` tenancy key:

1. **Allowlist (`ANTIPHONY_ALLOWED_APP_DIDS`)** — The deployment operator lists permitted app DIDs in config.
2. **Registration (`tenants` table)** — The app calls `POST /xrpc/dev.antiphony.tenant.register` signed with its `#atproto` key to register itself (and optionally set `displayName` and `webhookUrl`).

There are no shared app secrets or static API tokens to provision or rotate.

## Steps

### 1. Provision an app DID and P-256 signing key

Generate an ECDSA P-256 (ES256) keypair for the app, keep the private key in your app's secret store (e.g. Cloudflare Worker secret), and publish the matching multibase Multikey (`z...`) as the `#atproto` verification method in the app's DID document.

For a `did:web` at `https://{domain}/.well-known/did.json`:

```json
{
  "@context": [
    "https://www.w3.org/ns/did/v1",
    "https://w3id.org/security/multikey/v1"
  ],
  "id": "did:web:{domain}",
  "verificationMethod": [
    {
      "id": "did:web:{domain}#atproto",
      "type": "Multikey",
      "controller": "did:web:{domain}",
      "publicKeyMultibase": "z..."
    }
  ],
  "service": [
    {
      "id": "#atproto_space_host",
      "type": "AtprotoSpaceHost",
      "serviceEndpoint": "https://api.antiphony.dev"
    }
  ]
}
```

- The `#atproto` `verificationMethod` is **required** for service-auth JWT verification (`apps/core-api/src/lib/atproto-service-auth.ts`).
- The `#atproto_space_host` service entry declares that this Antiphony deployment hosts spaces for the DID.
- `did:plc` is also supported for JWT verification (resolved via `https://plc.directory/{did}`).

### 2. Allowlist the app DID on core-api

Add the app's DID to `ANTIPHONY_ALLOWED_APP_DIDS` in `apps/core-api/wrangler.jsonc` (or `.dev.vars` locally) and deploy:

```
ANTIPHONY_ALLOWED_APP_DIDS="did:web:did.voxpop.audio,did:web:did.bardcast.app"
```

### 3. Register the tenant via XRPC

From the app's backend (using `@phonicfactory/antiphony-client`), call `dev.antiphony.tenant.register`:

```ts
import { createAntiphonyClient, createServiceAuthSigner, importPrivateKeyPkcs8 } from '@phonicfactory/antiphony-client';

const privateKey = await importPrivateKeyPkcs8(env.ANTIPHONY_APP_PRIVATE_KEY);
const client = createAntiphonyClient({
    baseUrl: 'https://api.antiphony.dev',
    signServiceAuth: createServiceAuthSigner({
        iss: 'did:web:did.bardcast.app',
        aud: 'did:web:api.antiphony.dev',
        privateKey,
    }),
});

await client.registerTenant({
    displayName: 'Bardcast',
    webhookUrl: 'https://bardcast.app/api/antiphony/webhook', // optional
});
```

`dev.antiphony.tenant.register` is idempotent: calling it again updates `displayName` or `webhookUrl`. Once registered, all `/xrpc/*` data methods are unlocked for that DID.

### 4. Verify

Call `client.getTenantRegistration()` or `client.getStats()` — both require only a valid service-auth JWT (no acting actor) and confirm end-to-end DID resolution, signature verification, allowlist, and registration.

## Key rotation

To rotate an app's `#atproto` key:

1. Note that core-api caches resolved `#atproto` keys for **1 hour** (in isolate memory and `PIN_CACHE` KV).
2. Publish the new key in the DID document, allow the cache TTL to expire (or clear `didkey:<did>` from `PIN_CACHE`), and switch the app to sign with the new private key.
