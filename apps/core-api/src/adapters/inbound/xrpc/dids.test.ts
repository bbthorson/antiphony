import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TenantDidRecord } from 'shared/types/dids';
import type { CustodyProof } from '@antiphony/core/appview/ports/did-registry-dependencies';
import { XRPC_NSID } from 'shared/nsid';

/**
 * Route tests for `dev.antiphony.tenant.{registerDid,getDid,listDids,unregisterDid}`.
 * Runs the real `DidRegistryService` over an in-memory store, so custody,
 * one-tenant-per-DID, and no-rewrite rules are the service's own.
 */

const { DidRegistryService } = await import('@antiphony/core/appview/services/did-registry');
const rows = new Map<string, TenantDidRecord>();
let custody: CustodyProof = { ok: true };
const didRegistryService = new DidRegistryService({
    getAppDid: (originAppId) => originAppId,
    isPinnedAppDid: (did) => did === 'did:web:test-app.example' || did === 'did:web:other-app.example',
    proveCustody: async () => custody,
    getTenantDid: async (did) => rows.get(did) ?? null,
    insertTenantDid: async (input) => {
        if (rows.has(input.did)) return 'exists';
        rows.set(input.did, { ...input, createdAt: new Date('2026-11-01T00:00:00Z') });
        return 'inserted';
    },
    deleteTenantDid: async (originAppId, did) => {
        const row = rows.get(did);
        if (!row || row.originAppId !== originAppId) return 'absent';
        rows.delete(did);
        return 'deleted';
    },
    listTenantDids: async (originAppId, { limit }) => {
        const mine = [...rows.values()].filter((r) => r.originAppId === originAppId);
        return { items: mine.slice(0, limit), nextCursor: null };
    },
});

vi.mock('../../../composition.js', () => ({
    servicesFor: () => ({
        didRegistryService,
        rateLimitStore: { hit: async () => 'under' as const },
    }),
}));

const TENANT_DID = 'did:web:test-app.example';
const OTHER_DID = 'did:web:other-app.example';
process.env.LOG_LEVEL = 'silent';

const { app } = await import('../../../app.js');
const { seedTestTenant, testAuthHeader } = await import('../../../lib/testing/test-auth.js');
await seedTestTenant(TENANT_DID);
await seedTestTenant(OTHER_DID);

const TABLE = 'did:plc:abcdefghijklmnopqrstuvwx';

const postXrpc = async (nsid: string, body: unknown, tenantDid = TENANT_DID) => {
    const path = `/xrpc/${nsid}`;
    return app().request(path, {
        method: 'POST',
        headers: {
            authorization: await testAuthHeader(tenantDid, 'POST', path),
            'content-type': 'application/json',
        },
        body: JSON.stringify(body),
    });
};

const getXrpc = async (nsid: string, query = '', tenantDid = TENANT_DID) => {
    const path = `/xrpc/${nsid}`;
    return app().request(`${path}${query}`, {
        headers: { authorization: await testAuthHeader(tenantDid, 'GET', path) },
    });
};

describe('XRPC dev.antiphony.tenant.* DID methods', () => {
    beforeEach(() => {
        rows.clear();
        custody = { ok: true };
    });

    it('registers a DID and idempotently returns it on repeat', async () => {
        const first = await postXrpc(XRPC_NSID.RegisterDid, {
            did: TABLE,
            role: 'group',
            subjectRef: 'table.thornwood',
        });
        expect(first.status).toBe(200);
        expect(await first.json()).toEqual({
            did: TABLE,
            role: 'group',
            subjectRef: 'table.thornwood',
            createdAt: '2026-11-01T00:00:00.000Z',
        });

        const second = await postXrpc(XRPC_NSID.RegisterDid, {
            did: TABLE,
            role: 'group',
            subjectRef: 'table.thornwood',
        });
        expect(second.status).toBe(200);
    });

    it("refuses another tenant's DID with 409 DidTaken, and hides it from their reads", async () => {
        await postXrpc(XRPC_NSID.RegisterDid, { did: TABLE, role: 'group' });

        const res = await postXrpc(XRPC_NSID.RegisterDid, { did: TABLE, role: 'group' }, OTHER_DID);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('DidTaken');

        expect((await getXrpc(XRPC_NSID.GetDid, `?did=${encodeURIComponent(TABLE)}`, OTHER_DID)).status).toBe(404);
        expect(await (await getXrpc(XRPC_NSID.ListDids, '', OTHER_DID)).json()).toEqual({ dids: [] });
    });

    it('answers disproved custody with 400 DidCustodyDisproved and unreachable with 503 DidUnreachable', async () => {
        custody = { ok: false, kind: 'disproof', reason: 'custody-endpoint-host-mismatch' };
        const disproved = await postXrpc(XRPC_NSID.RegisterDid, { did: TABLE, role: 'group' });
        expect(disproved.status).toBe(400);
        expect((await disproved.json()).error).toBe('DidCustodyDisproved');

        custody = { ok: false, kind: 'unreachable', reason: 'did-doc-fetch-failed' };
        const unreachable = await postXrpc(XRPC_NSID.RegisterDid, { did: TABLE, role: 'group' });
        expect(unreachable.status).toBe(503);
        expect((await unreachable.json()).error).toBe('DidUnreachable');
        expect(rows.size).toBe(0);
    });

    it('validates the body: an unknown role is a 400 InvalidRequest', async () => {
        const res = await postXrpc(XRPC_NSID.RegisterDid, { did: TABLE, role: 'person' });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('InvalidRequest');
    });

    it("reads and lists the tenant's own registrations", async () => {
        await postXrpc(XRPC_NSID.RegisterDid, { did: TABLE, role: 'group' });

        const got = await getXrpc(XRPC_NSID.GetDid, `?did=${encodeURIComponent(TABLE)}`);
        expect(got.status).toBe(200);
        expect((await got.json()).did).toBe(TABLE);

        const listed = await getXrpc(XRPC_NSID.ListDids, '?limit=10');
        expect(listed.status).toBe(200);
        expect(await listed.json()).toEqual({
            dids: [expect.objectContaining({ did: TABLE })],
        });
    });

    it('unregisters a DID, and answers a repeat with deleted: false', async () => {
        await postXrpc(XRPC_NSID.RegisterDid, { did: TABLE, role: 'group' });

        const first = await postXrpc(XRPC_NSID.UnregisterDid, { did: TABLE });
        expect(first.status).toBe(200);
        expect(await first.json()).toEqual({ deleted: true });

        const second = await postXrpc(XRPC_NSID.UnregisterDid, { did: TABLE });
        expect(second.status).toBe(200);
        expect(await second.json()).toEqual({ deleted: false });
    });

    it('requires a valid service auth JWT', async () => {
        const res = await app().request(`/xrpc/${XRPC_NSID.ListDids}`, {
            headers: { authorization: 'Bearer nope' },
        });
        expect(res.status).toBe(401);
    });
});
