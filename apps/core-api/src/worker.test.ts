import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * The Workers entry point — the runtime seam, not the routes.
 *
 * Three behaviours are worth pinning here because all of them are invisible in
 * normal operation and expensive when wrong:
 *
 *   - **`fetch` gates nothing.** Custody is proven per tenant in the auth
 *     middleware; re-proving the whole registry here would reinstate the boot
 *     gate's global blast radius, which is the thing the replacement fixes.
 *   - **The cron actually reaches the sweep.** `antiphony_sweep_expired()`
 *     shipped with the schema and had no caller at all; a wiring mistake here
 *     reproduces exactly that, silently.
 *   - **The queue consumer retries only what a retry could fix.** Denoise and
 *     transcribe bill on the attempt, not on the success, so acking what should
 *     retry loses work and retrying what should ack spends money. The decision
 *     itself lives in `lib/process-audio-job.ts`, shared with the HTTP re-drive
 *     route; what is asserted here is that this consumer honours it.
 */

process.env.LOG_LEVEL = 'silent';
// `worker.ts` calls `assertRequiredConfig()` at module scope, so importing it
// without this throws — which is the point of the assertion, covered directly
// in `app-config.test.ts`. Here it is setup, not the thing under test.
process.env.ANTIPHONY_PUBLIC_BASE_URL = 'https://api.test.antiphony.dev';

const revalidateAllPins = vi.fn(async () => ({ failures: [] as unknown[], changes: [] as unknown[] }));
const sqlQuery = vi.fn(async (_text?: string): Promise<Record<string, unknown>[]> => [
    { swept_table: 'rate_limits', deleted: 3 },
]);
const process_ = vi.fn(async () => true);
const hasPendingWork = vi.fn(async () => true);
const remoteSweep = vi.fn(async () => ({
    checked: 0,
    removed: 0,
    changed: 0,
    toDispatch: [] as { originAppId: string; uri: string }[],
    rechecksRequested: 0,
}));
const dispatchRemoteProcessing = vi.fn(async () => undefined);
const ensureTenantPin = vi.fn(async () => undefined);
let services: Record<string, unknown> = {};

// The queue consumer's job is the ack/retry decision, not the pass itself —
// `AudioProcessingService` has its own suite in packages/core.
vi.mock('@antiphony/core/services/audio-processing', async (importOriginal) => ({
    ...((await importOriginal()) as object),
    AudioProcessingService: class {
        process = process_;
        hasPendingWork = hasPendingWork;
    },
}));

vi.mock('./lib/app-did.js', () => ({
    revalidateAllPins,
    // Per-tenant custody proof. Its layering and failure classification are
    // `app-did.test.ts`'s subject; the middleware ordering is
    // `middleware/auth.test.ts`'s. What matters here is that the job runner
    // calls it, and what the consumer does when it refuses.
    ensureTenantPin,
    // `app.ts` reaches this through the post hydration path.
    getAppDid: () => 'did:web:test-app.example',
}));

vi.mock('./lib/audio-processing.js', async (importOriginal) => ({
    ...((await importOriginal()) as object),
    dispatchRemoteProcessing,
}));

vi.mock('./composition.js', () => ({
    servicesFor: () => services,
}));

/** Fresh module per case — the pin gate is isolate-scoped state by design. */
async function freshWorker() {
    vi.resetModules();
    return (await import('./worker.js')).default;
}

const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} };

beforeEach(() => {
    revalidateAllPins.mockClear();
    sqlQuery.mockClear();
    process_.mockClear();
    hasPendingWork.mockImplementation(async () => true);
    ensureTenantPin.mockClear();
    revalidateAllPins.mockImplementation(async () => ({ failures: [], changes: [] }));
    ensureTenantPin.mockImplementation(async () => undefined);
    process_.mockImplementation(async () => true);
    remoteSweep.mockClear();
    dispatchRemoteProcessing.mockClear();
    services = {
        backend: 'postgres',
        sql: { query: sqlQuery },
        audioProcessingDeps: {},
        remotePostService: { sweep: remoteSweep },
    };
});

/** One queue message, with its settlement recorded. */
function message(body: unknown, id = 'msg-1', attempts = 1) {
    const settled: string[] = [];
    const delays: (number | undefined)[] = [];
    return {
        settled,
        delays,
        msg: {
            id,
            body,
            attempts,
            ack: () => settled.push('ack'),
            retry: (options?: { delaySeconds?: number }) => {
                settled.push('retry');
                delays.push(options?.delaySeconds);
            },
        },
    };
}

function batch(messages: ReturnType<typeof message>['msg'][]) {
    const retried: string[] = [];
    return {
        retried,
        value: {
            queue: 'antiphony-processing',
            messages,
            retryAll: () => retried.push('all'),
        },
    };
}

const JOB = { originAppId: 'vox-pop', postId: 'p1' };

describe('worker fetch', () => {
    it('serves the app with no boot gate in front of it', async () => {
        // There is deliberately no whole-registry validation here. Doing it on
        // the first request would preserve the boot gate's worst property —
        // `validateAllPins` throws on the FIRST failure, so one bad tenant
        // fails every other tenant's requests. Custody is proven per tenant, in
        // the auth middleware. See worker.ts § There is no boot gate here.
        const worker = await freshWorker();
        const res = await worker.fetch(new Request('https://api.test/health'), {}, ctx);

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, backend: 'postgres' });
        expect(revalidateAllPins).not.toHaveBeenCalled();
    });
});

describe('worker scheduled — the TTL sweep', () => {
    const cron = { scheduledTime: 0, cron: '17 * * * *' };

    it('drives antiphony_sweep_expired()', async () => {
        const worker = await freshWorker();
        await worker.scheduled(cron, {}, ctx);

        expect(sqlQuery).toHaveBeenCalledWith('select * from antiphony_sweep_expired()');
    });

    it('survives a failing sweep without throwing at the runtime', async () => {
        // The sweep is pure space reclamation — it may run late, partially, or
        // not at all. A throw here would report a Cloudflare-side error on a
        // service that is fine.
        // Rejects the SWEEP specifically. `mockRejectedValueOnce` would now hit
        // the data-presence probe instead, since that runs first — the test
        // would still pass while testing something else entirely.
        sqlQuery.mockImplementation(async (text?: string) => {
            if (text?.includes('antiphony_sweep_expired')) throw new Error('connection reset');
            return [{ present: true }];
        });
        const worker = await freshWorker();

        await expect(worker.scheduled(cron, {}, ctx)).resolves.toBeUndefined();
    });

    it('rechecks remote posts on the same trigger, and dispatches the ones an edit left pending', async () => {
        const uri = 'at://did:plc:abcdefghijklmnopqrstuvwx/dev.antiphony.audio.post/3kremote00001';
        remoteSweep.mockResolvedValueOnce({ checked: 3, removed: 1, changed: 1, toDispatch: [{ originAppId: 'vox-pop', uri }], rechecksRequested: 0 });
        const worker = await freshWorker();
        await worker.scheduled(cron, {}, ctx);

        expect(remoteSweep).toHaveBeenCalledWith(200);
        expect(dispatchRemoteProcessing).toHaveBeenCalledWith('vox-pop', uri, {});
    });

    it('keeps sweeping when the remote-post sweep fails', async () => {
        remoteSweep.mockRejectedValueOnce(new Error('database unreachable'));
        const worker = await freshWorker();
        await expect(worker.scheduled(cron, {}, ctx)).resolves.toBeUndefined();
        expect(sqlQuery).toHaveBeenCalledWith('select * from antiphony_sweep_expired()');
    });

    it('probes data presence on the same trigger', async () => {
        // The incident this exists for: for ~20 minutes every surface read green
        // over an empty Neon and an empty R2, and nothing was watching. `/health`
        // can only report it when someone looks; this is the piece that looks.
        const worker = await freshWorker();
        await worker.scheduled(cron, {}, ctx);

        expect(sqlQuery).toHaveBeenCalledWith(
            'select exists(select 1 from posts limit 1) as present',
        );
    });

    it('no-ops when no SQL backend is bound', async () => {
        services = { backend: 'postgres' };
        const worker = await freshWorker();

        await expect(worker.scheduled(cron, {}, ctx)).resolves.toBeUndefined();
        expect(sqlQuery).not.toHaveBeenCalled();
    });
});

describe('worker queue — the audio-processing consumer', () => {
    it('acks a job that ran', async () => {
        const worker = await freshWorker();
        const m = message(JOB);
        await worker.queue(batch([m.msg]).value, {}, ctx);

        expect(process_).toHaveBeenCalledWith('vox-pop', 'p1');
        expect(m.settled).toEqual(['ack']);
    });

    it('runs a remote post by its URI, with no app-DID custody to prove (specs/audio-service-mode.md §6)', async () => {
        const worker = await freshWorker();
        const remoteUri = 'at://did:plc:abcdefghijklmnopqrstuvwx/dev.antiphony.audio.post/3kremote00001';
        const m = message({ originAppId: 'vox-pop', remoteUri });
        await worker.queue(batch([m.msg]).value, {}, ctx);

        expect(process_).toHaveBeenCalledWith('vox-pop', remoteUri);
        expect(ensureTenantPin).not.toHaveBeenCalled();
        expect(m.settled).toEqual(['ack']);
    });

    it('retries a declined lease with backoff rather than acking immediately', async () => {
        // When another runner holds the post (or a dead runner's lease hasn't expired yet),
        // acking immediately would lose the job if the previous runner crashed without completing.
        // Retrying with delay gives the lease time to expire or finish.
        process_.mockResolvedValueOnce(false);
        const worker = await freshWorker();
        const m = message(JOB);
        await worker.queue(batch([m.msg]).value, {}, ctx);

        expect(m.settled).toEqual(['retry']);
        expect(m.delays).toEqual([60]);
    });

    it('waits out a whole lease before the last retry, so a dead runner cannot dead-letter the job', async () => {
        const { PROCESSING_LEASE_MS } = await import('@antiphony/core/services/audio-processing');
        const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
        const maxRetries = Number(/"max_retries":\s*(\d+)/.exec(wrangler)?.[1]);
        expect(maxRetries).toBeGreaterThan(0);

        const worker = await freshWorker();
        const delays: number[] = [];
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            process_.mockResolvedValueOnce(false);
            const m = message(JOB, 'msg-1', attempt);
            await worker.queue(batch([m.msg]).value, {}, ctx);
            delays.push(m.delays[0]!);
        }

        expect(delays.at(-1)! * 1000).toBeGreaterThan(PROCESSING_LEASE_MS);
        // One delay per configured retry, so neither can change without the other.
        const { DECLINED_RETRY_DELAYS_SECONDS } = await import('./lib/process-audio-job.js');
        expect(delays).toEqual([...DECLINED_RETRY_DELAYS_SECONDS]);
    });

    it('acks a declined job with nothing left to do, such as a deleted post', async () => {
        process_.mockResolvedValueOnce(false);
        hasPendingWork.mockResolvedValueOnce(false);
        const worker = await freshWorker();
        const m = message(JOB);
        await worker.queue(batch([m.msg]).value, {}, ctx);

        expect(m.settled).toEqual(['ack']);
    });

    it('acks a malformed payload rather than replaying it until the queue gives up', async () => {
        const worker = await freshWorker();
        const m = message({ originAppId: 'vox-pop' });
        await worker.queue(batch([m.msg]).value, {}, ctx);

        expect(process_).not.toHaveBeenCalled();
        expect(m.settled).toEqual(['ack']);
    });

    it('retries when the pass threw', async () => {
        // An error escaping `process()` came from outside a stage's try/catch,
        // so it is infrastructure rather than this post. Nothing was recorded
        // and the lease was already released.
        process_.mockRejectedValueOnce(new Error('database unreachable'));
        const worker = await freshWorker();
        const m = message(JOB);
        await worker.queue(batch([m.msg]).value, {}, ctx);

        expect(m.settled).toEqual(['retry']);
    });

    it('settles each message on its own, so one bad payload does not drag the batch back', async () => {
        process_.mockResolvedValueOnce(true);
        const worker = await freshWorker();
        const good = message(JOB, 'good');
        const bad = message({ nope: true }, 'bad');
        const b = batch([good.msg, bad.msg]);

        await worker.queue(b.value, {}, ctx);

        expect(good.settled).toEqual(['ack']);
        expect(bad.settled).toEqual(['ack']);
        expect(b.retried).toEqual([]);
    });
});
