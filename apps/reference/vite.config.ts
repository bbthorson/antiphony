import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { devBff } from './server/dev-bff';

/**
 * Vite config for the Antiphony reference app.
 *
 * The app calls `/xrpc/*` on its OWN origin; the `devBff` plugin signs ES256
 * ATProto service-auth JWTs and forwards those calls server-side (see
 * `server/dev-bff.ts` for why that hop is mandatory rather than stylistic).
 *
 * Because nothing is cross-origin any more, no CORS policy constrains this
 * app — it behaves identically against a local core-api and the live API.
 * core-api carries no CORS middleware at all for exactly this reason.
 */
export default defineConfig(({ mode }) => {
    // Load .env files with an EMPTY prefix so the server-side vars
    // (`ANTIPHONY_APP_DID`, `ANTIPHONY_APP_PRIVATE_KEY`, `ANTIPHONY_CORE_API_URL`, …)
    // reach process.env for the dev BFF. Vite still only inlines `VITE_`-prefixed
    // vars into the client bundle, so the signing key cannot leak into it.
    Object.assign(process.env, loadEnv(mode, process.cwd(), ''));

    return {
        plugins: [react(), devBff()],
        server: { port: 3002, strictPort: true },
        preview: { port: 3002, strictPort: true },
    };
});
