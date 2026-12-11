import { resetServiceDidDocumentCache } from '../service-did-document.js';
import { generateServiceKey, type ServiceKeyPair } from '../service-key.js';

/**
 * Test helper: give this process a working service identity, which is what
 * spaces need (`spacesReadiness()`), and get back a function that undoes it.
 *
 * Sets a fresh service key pair, sets `ANTIPHONY_PUBLIC_BASE_URL` if unset,
 * clears `ANTIPHONY_SERVICE_DID` so the DID is the base URL's own `did:web`,
 * and resets the identity cache on the way in and out.
 */
const NAMES = [
    'ANTIPHONY_PUBLIC_BASE_URL',
    'ANTIPHONY_SERVICE_DID',
    'ANTIPHONY_SERVICE_SIGNING_KEY',
    'ANTIPHONY_SERVICE_PUBLIC_KEY',
] as const;

export async function configureServiceIdentity(): Promise<{ key: ServiceKeyPair; restore: () => void }> {
    const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
    const key = await generateServiceKey();
    process.env.ANTIPHONY_PUBLIC_BASE_URL ||= 'https://api.antiphony.dev';
    delete process.env.ANTIPHONY_SERVICE_DID;
    process.env.ANTIPHONY_SERVICE_SIGNING_KEY = key.privateKeyHex;
    process.env.ANTIPHONY_SERVICE_PUBLIC_KEY = key.publicKeyMultibase;
    resetServiceDidDocumentCache();
    return {
        key,
        restore: () => {
            for (const name of NAMES) {
                if (saved[name] === undefined) delete process.env[name];
                else process.env[name] = saved[name];
            }
            resetServiceDidDocumentCache();
        },
    };
}
