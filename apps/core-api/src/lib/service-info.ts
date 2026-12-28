/**
 * Single source of truth for the Antiphony core-api service version.
 *
 * Served by `GET /` and `GET /xrpc/dev.antiphony.server.describeServer`.
 */
export const SERVICE_INFO = {
    version: '0.12.10',
} as const;
