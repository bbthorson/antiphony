import { z } from 'zod';
import { RemotePostUriSchema, RemoteSpaceUriSchema, type RemoteThreadView } from 'shared/types/remote-posts';
import { parseRemoteSpaceUri } from '@antiphony/core/services/remote-posts';
import { servicesFor } from '../composition.js';

type Env = Record<string, unknown> | undefined;

/**
 * `getRemoteThread` parameters. Layer 2 (internal call-and-response AppView).
 */
export const GetRemoteThreadQuerySchema = z.object({
    root: RemotePostUriSchema,
    space: RemoteSpaceUriSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
});

/**
 * One page of the registered replies under `root`, with the root itself on
 * the first page when it is registered.
 */
export async function getRemoteThread(
    env: Env,
    originAppId: string,
    query: { root: string; space?: string; limit?: number; cursor?: string },
): Promise<RemoteThreadView> {
    const services = servicesFor(env);
    const page = await services.remoteThreadService.thread(originAppId, query.root, {
        limit: query.limit ?? 50,
        ...(query.space ? { space: parseRemoteSpaceUri(query.space) } : {}),
        ...(query.cursor ? { cursor: query.cursor } : {}),
    });
    const [root, replies] = await Promise.all([
        page.root ? services.remotePostService.hydrate(originAppId, [page.root]).then(([v]) => v) : Promise.resolve(null),
        services.remotePostService.hydrate(originAppId, page.replies),
    ]);
    return { root, replies, nextCursor: page.nextCursor };
}
