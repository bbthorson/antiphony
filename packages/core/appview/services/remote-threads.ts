import type { RemoteSpace } from 'shared/types/remote-posts';
import type { RemotePostRow } from '../../ports/remote-posts-dependencies';
import type { RemoteThreadDependencies } from '../ports/remote-threads-dependencies';

/** The most replies one thread page returns. */
const MAX_REMOTE_THREAD_PAGE = 100;

/**
 * RemoteThreadService — Layer 2 (internal call-and-response AppView) service
 * for reading registered remote posts as `reply.root` threads.
 */
export class RemoteThreadService {
    constructor(private readonly deps: RemoteThreadDependencies) {}

    /**
     * The registered replies under `rootUri`, with the root itself on the first page.
     * When `page.space` is given, only replies in that space are returned; the root
     * lookup is unfiltered so a prompt outside the reply space still comes back.
     * Without `page.space`, replies across every space (and flat replies) are returned.
     */
    async thread(
        originAppId: string,
        rootUri: string,
        page: { limit: number; cursor?: string; space?: RemoteSpace },
    ): Promise<{ root: RemotePostRow | null; replies: RemotePostRow[]; nextCursor: string | null }> {
        const limit = Math.max(1, Math.min(page.limit, MAX_REMOTE_THREAD_PAGE));
        const [root, replies] = await Promise.all([
            page.cursor ? Promise.resolve(null) : this.deps.getRemotePost(originAppId, rootUri),
            this.deps.listThread(originAppId, rootUri, {
                limit,
                cursor: page.cursor,
                ...(page.space ? { space: page.space } : {}),
            }),
        ]);
        return { root, replies: replies.items, nextCursor: replies.nextCursor };
    }
}
