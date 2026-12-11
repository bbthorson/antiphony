import { publicBaseUrl, publicDidWeb, serviceDid, servicePublicKey, serviceSigningKey } from './app-config.js';
import { logger } from './logger.js';
import { derivePublicKeyMultibase, looksLikePublicKeyMultibase } from './service-key.js';

/**
 * Antiphony's own DID document, served at `/.well-known/did.json`.
 *
 * The shape follows AT Protocol conventions and the way this codebase reads
 * tenants' documents (`app-did.ts`, `signed-service-auth.ts`): a `Multikey`
 * verification method with the fragment `#atproto`, which is where atproto
 * resolvers look for a DID's signing key, and a service entry whose fragment
 * and type follow `#atproto_labeler` / `AtprotoLabeler`, namespaced to us. The
 * `@context` list is the pair atproto's own documents carry.
 */
export interface ServiceDidDocument {
    '@context': string[];
    id: string;
    verificationMethod: {
        id: string;
        type: 'Multikey';
        controller: string;
        publicKeyMultibase: string;
    }[];
    service: { id: string; type: string; serviceEndpoint: string }[];
}

/**
 * The verdict for one pair of key values: `null` when they agree, otherwise
 * why not. It is cached because deriving the public key is async crypto, and
 * the answer only changes when a value does. The cache is one entry keyed by
 * both values, so a rotated secret or var is picked up by the next request in
 * a live isolate instead of waiting for a restart. The DID and base URL are not
 * part of the key: they are cheap string reads, checked on every request.
 */
let cached: { key: string; verdict: Promise<string | null> } | undefined;

/** Forget the cached verdict. Tests need a fresh derivation per case. */
export function resetServiceDidDocumentCache(): void {
    cached = undefined;
}

/**
 * Why the private key does not derive the configured public key, or `null`
 * when it does. Logs once per isolate and pair when it does not, and never
 * logs a key: the reason names the two settings and nothing else, because the
 * private one is a secret and a log (or `/health`) is a place it must not end
 * up.
 */
async function keyMismatch(privateKey: string, publicKey: string): Promise<string | null> {
    const key = `${privateKey}\n${publicKey}`;
    if (cached?.key !== key) {
        cached = {
            key,
            verdict: (async () => {
                let reason: string | null = null;
                if (!looksLikePublicKeyMultibase(publicKey)) {
                    reason = 'ANTIPHONY_SERVICE_PUBLIC_KEY is not a multibase Multikey (z…)';
                } else {
                    const derived = await derivePublicKeyMultibase(privateKey);
                    if (derived === null) {
                        reason = 'ANTIPHONY_SERVICE_SIGNING_KEY is not a 64-character hex P-256 private key';
                    } else if (derived !== publicKey) {
                        reason =
                            'ANTIPHONY_SERVICE_PUBLIC_KEY does not match the public key derived from ANTIPHONY_SERVICE_SIGNING_KEY';
                    }
                }
                if (reason) logger.error(`[service-did] ${reason}; not publishing the DID document`);
                return reason;
            })(),
        };
    }
    return cached.verdict;
}

/**
 * Whether this deployment has a working identity: a DID document it can
 * publish, backed by a key it can sign with. `reason` says what is missing,
 * naming settings and never values, so `/health` can show it.
 *
 * Every condition has to hold, and each is there so the document is never
 * wrong rather than merely absent:
 *
 *   - the DID is exactly `did:web` of this deployment's host. A document at
 *     `/.well-known/did.json` can only be the document of that DID, so an
 *     `ANTIPHONY_SERVICE_DID` naming another host or a path would otherwise be
 *     served under an `id` the URL does not resolve;
 *   - both settings are present, so a deployment with no key behaves exactly as
 *     it did before this route existed;
 *   - the private key derives the public one, so the document never advertises
 *     a key the service cannot sign with. Setting the secret first and the var
 *     second keeps that true during a rollout.
 *
 * Anything that signs as this service and expects others to verify it
 * (webhooks, signed playback URLs) should gate on this rather than on the
 * private key alone: a signature by a key the document does not publish is one
 * nobody else can check.
 */
export type ServiceIdentity = { ready: true; document: ServiceDidDocument } | { ready: false; reason: string };

export async function serviceIdentity(): Promise<ServiceIdentity> {
    const endpoint = publicBaseUrl();
    if (!endpoint) return { ready: false, reason: 'ANTIPHONY_PUBLIC_BASE_URL is unset' };
    const did = serviceDid();
    if (!did || did !== publicDidWeb()) {
        return { ready: false, reason: "ANTIPHONY_SERVICE_DID is not this host's did:web" };
    }

    const privateKey = serviceSigningKey();
    const publicKey = servicePublicKey();
    if (!privateKey) return { ready: false, reason: 'ANTIPHONY_SERVICE_SIGNING_KEY is unset' };
    if (!publicKey) return { ready: false, reason: 'ANTIPHONY_SERVICE_PUBLIC_KEY is unset' };
    const mismatch = await keyMismatch(privateKey, publicKey);
    if (mismatch) return { ready: false, reason: mismatch };

    return {
        ready: true,
        document: {
            '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1'],
            id: did,
            verificationMethod: [
                {
                    id: `${did}#atproto`,
                    type: 'Multikey',
                    controller: did,
                    publicKeyMultibase: publicKey,
                },
            ],
            service: [{ id: '#antiphony_audio', type: 'AntiphonyAudioService', serviceEndpoint: endpoint }],
        },
    };
}

/** The document to serve, or `null` for "answer 404 as before". See `serviceIdentity()`. */
export async function serviceDidDocument(): Promise<ServiceDidDocument | null> {
    const identity = await serviceIdentity();
    return identity.ready ? identity.document : null;
}
