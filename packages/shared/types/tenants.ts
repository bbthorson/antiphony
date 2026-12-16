import { z } from 'zod';
import { httpsUrl } from './url';

/**
 * Schemas for ATProto-native tenant registration (`dev.antiphony.tenant.register`,
 * `dev.antiphony.tenant.getRegistration`).
 */

export const TenantViewSchema = z.object({
    did: z.string().min(1),
    displayName: z.string().max(120).optional(),
    webhookUrl: httpsUrl().max(2048).optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
});
export type TenantView = z.infer<typeof TenantViewSchema>;

export const RegisterTenantRequestSchema = z.object({
    displayName: z.string().max(120).optional(),
    webhookUrl: z.string().max(2048).optional(),
});
export type RegisterTenantRequest = z.infer<typeof RegisterTenantRequestSchema>;
