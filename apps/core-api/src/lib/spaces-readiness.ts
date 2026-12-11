import { serviceIdentity } from './service-did-document.js';

/**
 * Whether this deployment can hold spaces, and if not, why
 * (specs/playback-signing-with-service-did.md § 2).
 *
 * Audio in a space plays only from a URL signed with the service's `#atproto`
 * key, so spaces need a working service identity: a DID document this
 * deployment publishes, backed by a key it can sign with. Without one it
 * refuses to create a space (`putSpace` answers 503) rather than store private
 * audio it could not serve, and `/health` says so.
 *
 * `reason` names settings, never values.
 */
export type SpacesReadiness = { status: 'ready' } | { status: 'unavailable'; reason: string };

export async function spacesReadiness(): Promise<SpacesReadiness> {
    const identity = await serviceIdentity();
    if (identity.ready) return { status: 'ready' };
    return { status: 'unavailable', reason: `no service identity to sign playback URLs with: ${identity.reason}` };
}
