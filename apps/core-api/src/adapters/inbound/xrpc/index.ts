import { Hono } from 'hono';
import { createXrpcErrorHandler } from './errors.js';
import {
    GetAudioQuerySchema,
    GetPlaybackUrlQuerySchema,
    registerAudioCoreRoutes,
} from './audio-core.js';
import {
    GetDidQuerySchema,
    GetPostQuerySchema,
    GetThreadQuerySchema,
    ListDidsQuerySchema,
    ListPostsQuerySchema,
    appViewUploadHooks,
    registerAppViewRoutes,
} from '../../../appview/xrpc.js';
import { APPVIEW_XRPC_ERROR_SYMBOLS } from '../../../appview/xrpc-errors.js';

/**
 * The XRPC inbound adapter, mounted at `/xrpc/*`.
 *
 * Composes two internal layers with zero breaking changes to existing Vox Pop
 * or Bardcast routes:
 *   - Layer 1 (`./audio-core.ts`): flat, unopinionated audio processing,
 *     playback, remote post registration, and tenant health.
 *   - Layer 2 (`../../../appview/xrpc.ts`): internal call-and-response AppView
 *     (`getThread`, `getRemoteThread`, hosted posts, hosted Spaces, custodial
 *     multi-DID tenancy, and tenant stats).
 */
export {
    GetAudioQuerySchema,
    GetDidQuerySchema,
    GetPlaybackUrlQuerySchema,
    GetPostQuerySchema,
    GetThreadQuerySchema,
    ListDidsQuerySchema,
    ListPostsQuerySchema,
};

export function xrpcRoute(): Hono {
    const app = new Hono();

    // The XRPC error dialect. Mounted here rather than on the parent app so
    // REST keeps its own envelope; Hono routes throws from these routes (and
    // from the middleware below) to this handler.
    app.onError(createXrpcErrorHandler(APPVIEW_XRPC_ERROR_SYMBOLS));

    registerAudioCoreRoutes(app, { hostedSpaceHooks: appViewUploadHooks });
    registerAppViewRoutes(app);

    return app;
}
