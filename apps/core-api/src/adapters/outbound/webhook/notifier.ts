import { P256Keypair } from '@atproto/crypto';
import type { Logger } from '@antiphony/core/ports/logger';
import type { TenantDependencies } from '@antiphony/core/ports/tenant-dependencies';
import type {
    ProcessingNotifierPort,
    StageSettledEvent,
} from '@antiphony/core/ports/processing-notifier';
import type { DeletionNotifierPort, PostDeletedEvent } from '@antiphony/core/ports/deletion-notifier';
import type { RemoteNotifierPort, RemotePostEvent } from '@antiphony/core/ports/remote-notifier';
import {
    WEBHOOK_EVENT_ID_HEADER,
    WEBHOOK_ISSUER_HEADER,
    WEBHOOK_SIGNATURE_HEADER,
    WEBHOOK_TIMESTAMP_HEADER,
    type PostDeletedWebhook,
    type RemoteChangedWebhook,
    type RemoteRecheckRequestedWebhook,
    type StageSettledWebhook,
    type WebhookEvent,
} from 'shared/types/webhooks';
import { serviceDid, serviceSigningKey } from '../../../lib/app-config.js';

/**
 * HTTP + ES256 DID-signed webhook notifier — POSTs enrichment, deletion, and
 * remote-post events to the tenant's registered `webhookUrl` (from `tenants`),
 * signed with Antiphony's own P-256 `#atproto` key (`ANTIPHONY_SERVICE_SIGNING_KEY`).
 *
 * Receivers verify `X-Antiphony-Signature: es256=<base64url>` against the
 * `#atproto` public key in Antiphony's DID document (`/.well-known/did.json`)
 * — zero shared secrets.
 */

const TIMEOUT_MS = 3000;
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 200;

function bytesToBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let cachedKeypair: { hex: string; keypair: Promise<P256Keypair> } | undefined;

async function loadSigningKeypair(privateKeyHex: string): Promise<P256Keypair> {
    if (cachedKeypair?.hex !== privateKeyHex) {
        cachedKeypair = {
            hex: privateKeyHex,
            keypair: P256Keypair.import(privateKeyHex),
        };
    }
    return cachedKeypair.keypair;
}

export function webhookNotifier(
    logger: Logger,
    tenantDeps: Pick<TenantDependencies, 'getTenant'>,
    fetchImpl: typeof fetch = fetch,
    sleep: (ms: number) => Promise<void> = defaultSleep,
): ProcessingNotifierPort & DeletionNotifierPort & RemoteNotifierPort {
    async function resolveTarget(originAppId: string): Promise<string | null> {
        try {
            const tenant = await tenantDeps.getTenant(originAppId);
            return tenant?.webhookUrl ?? null;
        } catch (err) {
            logger.warn({ err, originAppId }, '[webhook] failed to read tenant webhookUrl; skipping delivery');
            return null;
        }
    }

    return {
        async notify(event: StageSettledEvent): Promise<void> {
            const url = await resolveTarget(event.originAppId);
            if (!url) return;
            await deliver(
                url,
                {
                    type: 'stage.settled',
                    ...(event.postId !== undefined
                        ? ({ postId: event.postId } satisfies Pick<StageSettledWebhook, 'postId'>)
                        : {}),
                    uri: event.uri,
                    originAppId: event.originAppId,
                    stage: event.stage,
                    status: event.status,
                    occurredAt: event.occurredAt,
                } satisfies StageSettledWebhook,
                {
                    eventId: `${event.postId ?? event.uri}:${event.stage}:${event.status}`,
                    timestamp: event.occurredAt,
                    context: {
                        originAppId: event.originAppId,
                        ...(event.postId !== undefined ? { postId: event.postId } : { uri: event.uri }),
                        stage: event.stage,
                    },
                    label: 'stage-settled',
                },
                logger,
                fetchImpl,
                sleep,
            );
        },

        async notifyDeleted(event: PostDeletedEvent): Promise<void> {
            const url = await resolveTarget(event.originAppId);
            if (!url) return;
            await deliver(
                url,
                {
                    type: 'post.deleted',
                    originAppId: event.originAppId,
                    postId: event.postId,
                    uri: event.uri,
                    kind: event.kind,
                    occurredAt: event.occurredAt,
                } satisfies PostDeletedWebhook,
                {
                    eventId: `${event.postId}:deleted`,
                    timestamp: event.occurredAt,
                    context: { originAppId: event.originAppId, postId: event.postId },
                    label: 'post-deleted',
                },
                logger,
                fetchImpl,
                sleep,
            );
        },

        async notifyRemote(event: RemotePostEvent): Promise<void> {
            const url = await resolveTarget(event.originAppId);
            if (!url) return;
            await deliver(
                url,
                {
                    type: event.type,
                    originAppId: event.originAppId,
                    uri: event.uri,
                    ...(event.cid !== undefined ? ({ cid: event.cid } satisfies Pick<RemoteChangedWebhook, 'cid'>) : {}),
                    ...(event.space !== undefined
                        ? ({ space: event.space } satisfies Pick<RemoteRecheckRequestedWebhook, 'space'>)
                        : {}),
                    occurredAt: event.occurredAt,
                },
                {
                    eventId:
                        event.type === 'remote.recheck_requested'
                            ? `${event.uri}:${event.type}:${event.occurredAt}`
                            : `${event.uri}:${event.type}${event.cid ? `:${event.cid}` : ''}`,
                    timestamp: event.occurredAt,
                    context: { originAppId: event.originAppId, uri: event.uri },
                    label: event.type,
                },
                logger,
                fetchImpl,
                sleep,
            );
        },
    };
}

interface Delivery {
    eventId: string;
    timestamp: string;
    context: Record<string, string>;
    label: string;
}

async function deliver(
    url: string,
    payload: WebhookEvent,
    delivery: Delivery,
    logger: Logger,
    fetchImpl: typeof fetch,
    sleep: (ms: number) => Promise<void>,
): Promise<void> {
    const privateKeyHex = serviceSigningKey();
    if (!privateKeyHex) {
        logger.error(
            delivery.context,
            `[webhook] ANTIPHONY_SERVICE_SIGNING_KEY is unset; refusing to send unsigned ${delivery.label} webhook`,
        );
        return;
    }

    const body = JSON.stringify(payload);
    let signature: string;
    try {
        const keypair = await loadSigningKeypair(privateKeyHex);
        const sigBytes = await keypair.sign(new TextEncoder().encode(body));
        signature = `es256=${bytesToBase64Url(sigBytes)}`;
    } catch (err) {
        logger.error(
            { err, ...delivery.context },
            `[webhook] failed to sign ${delivery.label} webhook with ANTIPHONY_SERVICE_SIGNING_KEY`,
        );
        return;
    }

    const issuer = serviceDid();
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        [WEBHOOK_SIGNATURE_HEADER]: signature,
        [WEBHOOK_EVENT_ID_HEADER]: delivery.eventId,
        [WEBHOOK_TIMESTAMP_HEADER]: delivery.timestamp,
        ...(issuer ? { [WEBHOOK_ISSUER_HEADER]: issuer } : {}),
    };

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const res = await fetchImpl(url, {
                method: 'POST',
                headers,
                body,
                redirect: 'manual',
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            if (res.ok) return;
            const transient = res.status >= 500 || res.status === 429 || res.status === 408;
            if (!transient) {
                logger.error(
                    { ...delivery.context, status: res.status },
                    `[webhook] receiver rejected ${delivery.label} webhook (4xx); not retrying`,
                );
                return;
            }
            if (attempt === MAX_ATTEMPTS) {
                logger.error(
                    { ...delivery.context, status: res.status, attempts: attempt },
                    `[webhook] ${delivery.label} webhook failed after retries (transient status); dropped`,
                );
                return;
            }
        } catch (err) {
            if (attempt === MAX_ATTEMPTS) {
                logger.error(
                    { err, ...delivery.context, attempts: attempt },
                    `[webhook] ${delivery.label} webhook failed after retries; dropped`,
                );
                return;
            }
        }
        await sleep(RETRY_BACKOFF_MS);
    }
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
