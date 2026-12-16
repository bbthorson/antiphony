import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    AudioRenditionContainer,
    containerEnv,
    containerFetch,
    POOL_SIZE,
    type ContainerLike,
    type ContainerNamespaceLike,
    type ContainerStateLike,
} from './container.js';

/**
 * The Durable Object that fronts the ffmpeg container, and the transport the
 * adapters use to reach it.
 *
 * What has to hold: the container starts once however many requests arrive
 * together; it gets the Worker's secrets it needs and nothing else; nothing is
 * forwarded before `/health` answers; and a caller's time budget is honoured
 * even though a Durable Object stub may ignore a request signal.
 */

process.env.LOG_LEVEL = 'silent';

afterEach(() => {
    vi.useRealTimers();
});

function fakeContainer(opts: { running?: boolean; healthyAfter?: number } = {}) {
    let running = opts.running ?? false;
    let healthChecks = 0;
    const forwarded: Request[] = [];
    const container: ContainerLike & { startCalls: unknown[] } = {
        startCalls: [],
        get running() {
            return running;
        },
        start: vi.fn((options) => {
            container.startCalls.push(options);
            running = true;
        }),
        setInactivityTimeout: vi.fn(async () => {}),
        getTcpPort: vi.fn(() => ({
            fetch: async (input: string | Request) => {
                const url = typeof input === 'string' ? input : input.url;
                if (url.endsWith('/health')) {
                    healthChecks++;
                    if (healthChecks <= (opts.healthyAfter ?? 0)) throw new Error('connection refused');
                    return new Response('{"status":"ok"}');
                }
                forwarded.push(input as Request);
                return new Response('forwarded', { status: 200 });
            },
        })),
    };
    return { container, forwarded, healthChecks: () => healthChecks };
}

function state(container?: ContainerLike): ContainerStateLike {
    return { container, blockConcurrencyWhile: (cb) => cb() };
}

const ENV = {
    SYSTEM_AUTH_TOKEN: 'sys-tok',
    R2_ACCOUNT_ID: 'acct',
    R2_ACCESS_KEY_ID: 'key',
    R2_SECRET_ACCESS_KEY: 'secret',
    DATABASE_URL: 'postgres://not-for-the-container',
    BLOBS: { binding: true },
};

describe('AudioRenditionContainer', () => {
    it('starts the container once for concurrent requests, then forwards each to port 8080', async () => {
        const { container, forwarded } = fakeContainer();
        const durableObject = new AudioRenditionContainer(state(container), ENV);

        const responses = await Promise.all([
            durableObject.fetch(new Request('http://audio-rendition/trim', { method: 'POST', body: 'a' })),
            durableObject.fetch(new Request('http://audio-rendition/waveform', { method: 'POST', body: 'b' })),
        ]);

        expect(responses.map((r) => r.status)).toEqual([200, 200]);
        expect(container.start).toHaveBeenCalledTimes(1);
        expect(container.getTcpPort).toHaveBeenCalledWith(8080);
        expect(forwarded.map((r) => new URL(r.url).pathname).sort()).toEqual(['/trim', '/waveform']);
    });

    it("passes the container only the Worker settings it needs, never the database or a binding", async () => {
        const { container } = fakeContainer();
        await new AudioRenditionContainer(state(container), ENV).fetch(new Request('http://audio-rendition/render'));

        expect(container.startCalls[0]).toEqual({
            enableInternet: true,
            env: {
                SYSTEM_AUTH_TOKEN: 'sys-tok',
                R2_ACCOUNT_ID: 'acct',
                R2_ACCESS_KEY_ID: 'key',
                R2_SECRET_ACCESS_KEY: 'secret',
            },
        });
    });

    it('does not restart a container that is already running', async () => {
        const { container } = fakeContainer({ running: true });
        await new AudioRenditionContainer(state(container), ENV).fetch(new Request('http://audio-rendition/render'));

        expect(container.start).not.toHaveBeenCalled();
        expect(container.setInactivityTimeout).toHaveBeenCalled();
    });

    it('waits for /health before forwarding', async () => {
        vi.useFakeTimers();
        const { container, forwarded, healthChecks } = fakeContainer({ healthyAfter: 3 });

        const pending = new AudioRenditionContainer(state(container), ENV).fetch(
            new Request('http://audio-rendition/render'),
        );
        await vi.advanceTimersByTimeAsync(1_000);
        const res = await pending;

        expect(res.status).toBe(200);
        expect(healthChecks()).toBe(4);
        expect(forwarded).toHaveLength(1);
    });

    it('answers 503 when the container never becomes ready, and retries on the next request', async () => {
        vi.useFakeTimers();
        const { container } = fakeContainer({ healthyAfter: Number.POSITIVE_INFINITY });
        const durableObject = new AudioRenditionContainer(state(container), ENV);

        const pending = durableObject.fetch(new Request('http://audio-rendition/render'));
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await pending).status).toBe(503);

        const again = durableObject.fetch(new Request('http://audio-rendition/render'));
        await vi.advanceTimersByTimeAsync(30_000);
        await again;
        // A second readiness attempt ran rather than a cached failure.
        expect(container.setInactivityTimeout).toHaveBeenCalledTimes(2);
    });

    it('answers 503 when no container is attached to the class', async () => {
        const res = await new AudioRenditionContainer(state(undefined), ENV).fetch(
            new Request('http://audio-rendition/render'),
        );
        expect(res.status).toBe(503);
    });
});

describe('containerEnv', () => {
    it('drops empty values and anything that is not a string', () => {
        expect(containerEnv({ SYSTEM_AUTH_TOKEN: ' ', R2_ACCOUNT_ID: 42, LOG_LEVEL: 'info' })).toEqual({
            LOG_LEVEL: 'info',
        });
    });
});

describe('containerFetch', () => {
    function namespace(respond: (req: Request) => Promise<Response>) {
        const names: string[] = [];
        const ns: ContainerNamespaceLike = {
            idFromName: (name) => {
                names.push(name);
                return name;
            },
            get: () => ({ fetch: respond }),
        };
        return { ns, names };
    }

    it('sends the request to a pool instance by name', async () => {
        const seen: Request[] = [];
        const { ns, names } = namespace(async (req) => {
            seen.push(req);
            return new Response('ok');
        });

        const res = await containerFetch(ns, () => 0.99)('http://audio-rendition/render', {
            method: 'POST',
            headers: { authorization: 'Bearer t' },
            body: '{}',
        });

        expect(await res.text()).toBe('ok');
        expect(names).toEqual([`instance-${POOL_SIZE - 1}`]);
        expect(seen[0]!.headers.get('authorization')).toBe('Bearer t');
    });

    it("rejects at the caller's deadline even if the stub never answers", async () => {
        const { ns } = namespace(() => new Promise<Response>(() => {}));
        const controller = new AbortController();

        const pending = containerFetch(ns)('http://audio-rendition/render', { signal: controller.signal });
        controller.abort(new DOMException('budget spent', 'TimeoutError'));

        await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
    });
});
