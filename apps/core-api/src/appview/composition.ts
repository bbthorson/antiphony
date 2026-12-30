import { AudioPostService } from '@antiphony/core/appview/services/audio-posts';
import { SpaceService } from '@antiphony/core/appview/services/spaces';
import { DidRegistryService } from '@antiphony/core/appview/services/did-registry';
import { PostDeletionService } from '@antiphony/core/appview/services/post-deletion';
import { TenantStatsService } from '@antiphony/core/appview/services/tenant-stats';
import { RemoteThreadService } from '@antiphony/core/appview/services/remote-threads';
import type { AudioPostDependencies } from '@antiphony/core/appview/ports/audio-posts-dependencies';
import type { AudioProcessingDependencies } from '@antiphony/core/ports/audio-processing-dependencies';
import type { RemotePostRow } from '@antiphony/core/ports/remote-posts-dependencies';
import type { StorageService } from '@antiphony/core/services/storage';
import type { webhookNotifier } from '../adapters/outbound/webhook/notifier.js';
import type { SqlClient } from '../ports/sql-client.js';
import { logger } from '../lib/logger.js';
import { APP_CONFIG } from '../lib/app-config.js';
import { postgresAudioPostDependencies } from './postgres/audio-posts-dependencies.js';
import { postgresAudioProcessingDependencies } from './postgres/audio-processing-dependencies.js';
import { postgresSpaceDependencies } from './postgres/space-dependencies.js';
import { postgresDidRegistryDependencies } from './postgres/did-registry-dependencies.js';
import { postgresPostDeletionDependencies } from './postgres/post-deletion-dependencies.js';
import { postgresTenantStatsDependencies } from './postgres/tenant-stats-dependencies.js';
import { postgresRemoteThreadDependencies } from './postgres/remote-threads-dependencies.js';

export interface AppViewServices {
    audioPostService: AudioPostService;
    /** A tenant's atproto spaces (specs/spaces.md). */
    spaceService: SpaceService;
    /** DIDs a tenant may write under besides its app DID (specs/did-plc-and-multi-did-tenancy.md §3). */
    didRegistryService: DidRegistryService;
    /** Deleting posts and their audio (specs/deletion.md). */
    postDeletionService: PostDeletionService;
    /** Counts of the tenant's own posts (specs/tenancy-stats.md). */
    tenantStatsService: TenantStatsService;
    /** Layer 2 thread reads over registered remote posts (`reply.root`). */
    remoteThreadService: RemoteThreadService;
    audioPostDeps: AudioPostDependencies;
    audioProcessingDeps: AudioProcessingDependencies;
}

export function createAppViewServices(args: {
    sql: SqlClient;
    storage: StorageService;
    notifier: ReturnType<typeof webhookNotifier>;
    getRemotePost: (originAppId: string, uri: string) => Promise<RemotePostRow | null>;
}): AppViewServices {
    const { sql, storage, notifier, getRemotePost } = args;
    const audioPostDeps = postgresAudioPostDependencies(sql, storage);
    const audioProcessingDeps = postgresAudioProcessingDependencies(sql, storage);

    return {
        audioPostService: new AudioPostService(audioPostDeps),
        spaceService: new SpaceService(postgresSpaceDependencies(sql)),
        didRegistryService: new DidRegistryService(
            postgresDidRegistryDependencies(sql, { expectedPdsHost: APP_CONFIG.PDS_HOST }),
        ),
        postDeletionService: new PostDeletionService(
            postgresPostDeletionDependencies(sql, audioPostDeps, storage),
            notifier,
            logger,
        ),
        tenantStatsService: new TenantStatsService(postgresTenantStatsDependencies(sql)),
        remoteThreadService: new RemoteThreadService(
            postgresRemoteThreadDependencies(sql, getRemotePost),
        ),
        audioPostDeps,
        audioProcessingDeps,
    };
}
