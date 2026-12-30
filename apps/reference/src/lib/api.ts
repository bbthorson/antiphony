import { AntiphonyClientError, createAntiphonyClient } from '@phonicfactory/antiphony-client';
import type { CreateAudioPostRequest } from '@phonicfactory/antiphony-shared/api-codecs';
import type { AudioPostView } from '@phonicfactory/antiphony-shared/types/audio';
import type { BlobRef } from '@phonicfactory/antiphony-shared/types/blob';

/**
 * Typed client for the Antiphony core-api `/xrpc/*` surface.
 *
 * This is the whole point of the reference app: a NEUTRAL client that drives
 * the published contract end to end using `@phonicfactory/antiphony-client` and
 * `@phonicfactory/antiphony-shared` types — no product-specific code.
 *
 * ## No credential lives here
 *
 * The client carries no key and sets no `Authorization` header. Antiphony
 * authenticates *applications* via short-lived ES256 ATProto inter-service
 * JWTs signed by the app's `#atproto` key, which must never reach a browser
 * bundle. Calls go to `/xrpc/*` on this app's own origin and the dev BFF
 * (`server/dev-bff.ts`) signs each request and attaches the acting-actor
 * assertion server-side.
 *
 * That is the shape of a real integration too — your BFF replaces the Vite
 * middleware, and this file doesn't change.
 */

class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string) {
        super(message);
        this.name = 'ApiError';
    }
}

function rkeyFromUri(uri: string): string {
    return uri.slice(uri.lastIndexOf('/') + 1);
}

function wrapError(err: unknown): never {
    if (err instanceof AntiphonyClientError) {
        throw new ApiError(err.message, err.status, err.code);
    }
    throw err;
}

export class AntiphonyClient {
    private readonly client;

    /**
     * @param baseUrl Same-origin by default (`''`) so requests hit the dev BFF.
     *   A real app points this at its own backend, never at core-api directly.
     */
    constructor(baseUrl: string = '') {
        this.client = createAntiphonyClient({ baseUrl });
    }

    /**
     * Upload audio bytes via `dev.antiphony.audio.uploadAudio`. core-api stores
     * them content-addressed and returns the canonical blob ref — pass it
     * verbatim as the embed's `audio`.
     */
    async uploadAudio(blob: Blob, _filename: string): Promise<BlobRef> {
        // Strip `;codecs=opus` parameters (MediaRecorder appends them, which the
        // upload MIME allowlist normalizes/validates).
        const contentType = blob.type.split(';')[0] || 'audio/webm';
        try {
            const bytes = await blob.arrayBuffer();
            const result = await this.client.uploadAudio({ bytes, contentType });
            return result.blob;
        } catch (err) {
            wrapError(err);
        }
    }

    /** Create a `dev.antiphony.audio.post`. Returns the new post rkey (id). */
    async createPost(req: CreateAudioPostRequest): Promise<string> {
        try {
            const { uri } = await this.client.createPost(req);
            return rkeyFromUri(uri);
        } catch (err) {
            wrapError(err);
        }
    }

    /** Fetch a hydrated post view (audio URL + lifted transcript + viewer state). */
    async getPost(id: string): Promise<AudioPostView> {
        try {
            return await this.client.getPost(id);
        } catch (err) {
            wrapError(err);
        }
    }
}
