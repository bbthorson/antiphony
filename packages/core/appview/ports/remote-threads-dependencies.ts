import type { RemoteSpace } from 'shared/types/remote-posts';
import type { RemotePostRow } from '../../ports/remote-posts-dependencies';

/**
 * Layer 2 (internal AppView) port for querying registered remote posts as
 * call-and-response threads (`reply.root`).
 */
export interface RemoteThreadDependencies {
    getRemotePost(originAppId: string, uri: string): Promise<RemotePostRow | null>;

    /** Registered replies whose `reply.root` is `rootUri`, oldest first, paged by URI. Optionally restricted to one space. */
    listThread(
        originAppId: string,
        rootUri: string,
        page: { limit: number; cursor?: string; space?: RemoteSpace },
    ): Promise<{ items: RemotePostRow[]; nextCursor: string | null }>;
}
