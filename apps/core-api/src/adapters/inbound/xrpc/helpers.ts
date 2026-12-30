import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { xrpcError, xrpcSymbol } from './errors.js';

/**
 * Parse a query string or a procedure's body against a schema, answering in
 * the XRPC dialect on failure. Returns the parsed value, or a `Response` to
 * return as-is.
 */
export function parseInput<T extends z.ZodTypeAny>(
    c: Context,
    schema: T,
    raw: unknown,
): { ok: true; value: z.infer<T> } | { ok: false; response: Response } {
    const result = schema.safeParse(raw);
    if (result.success) return { ok: true, value: result.data };
    // XRPC has no `issues` field, so the offending parameters go in the message
    // — otherwise the caller gets "InvalidRequest" with nothing to act on.
    const detail = result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
    return {
        ok: false,
        response: c.json(xrpcError('InvalidRequest', detail), 400),
    };
}

/**
 * The body limit for a procedure, refused in the XRPC dialect.
 */
export function xrpcBodyLimit(maxSize: number) {
    return bodyLimit({
        maxSize,
        onError: (c) => c.json(xrpcError(xrpcSymbol(413), 'Request body too large'), 413),
    });
}
