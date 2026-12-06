#!/usr/bin/env node
/**
 * Docs drift linter (`npm run test:docs`).
 *
 * Mechanical checks that fail CI when documentation drifts from the codebase:
 *   1. Retired env vars, headers, scripts, and removed REST routes must not
 *      appear in public docs or active onboarding/auth specs.
 *   2. Every `process.env.*` variable read by `apps/core-api/src/` (excluding
 *      build metadata) must be documented in `configuration.md`.
 *   3. Every 4-segment `dev.antiphony.<group>.<name>` NSID mentioned in docs
 *      must exist in `lexicons/dev/antiphony/**\/*.json`.
 *   4. Every internal `/section/page/` link in `apps/docs/src/content/docs/`
 *      must resolve to an existing Starlight page.
 */

import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const errors = [];

function readText(relPath) {
    return readFileSync(join(REPO_ROOT, relPath), 'utf8');
}

// ---------------------------------------------------------------------------
// 1. Retired symbols & removed REST paths
// ---------------------------------------------------------------------------

const DOC_FILES = [
    ...globSync('apps/docs/src/content/docs/**/*.{md,mdx}', { cwd: REPO_ROOT }),
    ...globSync('apps/docs/src/components/**/*.astro', { cwd: REPO_ROOT }),
    'README.md',
    'deploy/README.md',
    'apps/docs/README.md',
    'apps/reference/README.md',
    'specs/service-auth.md',
    'specs/tenant-onboarding.md',
].sort();

const RETIRED_PATTERNS = [
    { label: 'ANTIPHONY_APP_TOKENS', re: /\bANTIPHONY_APP_TOKENS\b/ },
    { label: 'ANTIPHONY_APP_DIDS', re: /\bANTIPHONY_APP_DIDS\b/ },
    { label: 'ANTIPHONY_APP_DID_DOC_HASHES', re: /\bANTIPHONY_APP_DID_DOC_HASHES\b/ },
    { label: 'ANTIPHONY_SERVICE_TOKEN', re: /\bANTIPHONY_SERVICE_TOKEN\b/ },
    { label: 'ANTIPHONY_APP_WEBHOOK_URLS', re: /\bANTIPHONY_APP_WEBHOOK_URLS\b/ },
    { label: 'ANTIPHONY_APP_WEBHOOK_SECRETS', re: /\bANTIPHONY_APP_WEBHOOK_SECRETS\b/ },
    { label: 'X-Antiphony-Service-Auth', re: /\bX-Antiphony-Service-Auth\b/ },
    { label: 'validate:pins', re: /\bvalidate:pins\b/ },
    { label: 'gen:openapi', re: /\bgen:openapi\b/ },
    { label: '/api/reference', re: /\/api\/reference(?:\/|\)|"|')/ },
    { label: '/api/v1/posts', re: /\/api\/v1\/posts\b/ },
    { label: '/api/v1/spaces', re: /\/api\/v1\/spaces\b/ },
    { label: '/api/v1/dids', re: /\/api\/v1\/dids\b/ },
    { label: '/api/v1/remote-posts', re: /\/api\/v1\/remote-posts\b/ },
    { label: '/api/v1/stats', re: /\/api\/v1\/stats\b/ },
    { label: '/api/v1/authors', re: /\/api\/v1\/authors\b/ },
    { label: '/api/v1/audio/upload', re: /\/api\/v1\/audio\/upload\b/ },
];

for (const file of DOC_FILES) {
    const lines = readText(file).split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const { label, re } of RETIRED_PATTERNS) {
            if (re.test(line)) {
                errors.push(`${file}:${i + 1}: retired reference "${label}"`);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Env var parity (core-api process.env.* → configuration.md)
// ---------------------------------------------------------------------------

const ENV_EXEMPT = new Set([
    'BUILD_TIME',
    'COMMIT_SHA',
]);

const coreApiSources = globSync('apps/core-api/src/**/*.ts', { cwd: REPO_ROOT }).filter(
    (f) => !f.endsWith('.test.ts') && !f.includes('/testing/'),
);

const codeEnvVars = new Set();
for (const file of coreApiSources) {
    const src = readText(file);
    for (const match of src.matchAll(/\bprocess\.env\.([A-Z][A-Z0-9_]+)\b/g)) {
        const name = match[1];
        if (!ENV_EXEMPT.has(name)) codeEnvVars.add(name);
    }
}

const configDoc = readText('apps/docs/src/content/docs/self-hosting/configuration.md');
for (const envVar of [...codeEnvVars].sort()) {
    if (!configDoc.includes(`\`${envVar}\``)) {
        errors.push(
            `apps/docs/src/content/docs/self-hosting/configuration.md: undocumented env var \`${envVar}\` (read in apps/core-api/src/)`,
        );
    }
}

// ---------------------------------------------------------------------------
// 3. Lexicon NSID parity (4-segment dev.antiphony.<group>.<name> in docs)
// ---------------------------------------------------------------------------

const knownNsids = new Set();
for (const file of globSync('lexicons/dev/antiphony/**/*.json', { cwd: REPO_ROOT })) {
    const doc = JSON.parse(readText(file));
    if (typeof doc.id === 'string') knownNsids.add(doc.id);
}
for (const match of readText('packages/shared/nsid.ts').matchAll(/'(dev\.antiphony\.[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*)'/g)) {
    knownNsids.add(match[1]);
}

const NSID_RE = /\bdev\.antiphony\.[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*\b/g;
for (const file of DOC_FILES) {
    const lines = readText(file).split('\n');
    for (let i = 0; i < lines.length; i++) {
        for (const match of lines[i].matchAll(NSID_RE)) {
            const nsid = match[0];
            if (!knownNsids.has(nsid)) {
                errors.push(`${file}:${i + 1}: unknown lexicon NSID "${nsid}" (not in lexicons/dev/antiphony/)`);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 4. Internal Starlight links resolve to real pages
// ---------------------------------------------------------------------------

const STARLIGHT_DOCS = globSync('apps/docs/src/content/docs/**/*.{md,mdx}', { cwd: REPO_ROOT });
const INTERNAL_LINK_RE = /\]\(\/([a-z0-9/_-]+?)(?:\/)?(?:#[^)]+)?\)/g;

for (const file of STARLIGHT_DOCS) {
    const lines = readText(file).split('\n');
    for (let i = 0; i < lines.length; i++) {
        for (const match of lines[i].matchAll(INTERNAL_LINK_RE)) {
            const slug = match[1];
            const candidates = [
                join(REPO_ROOT, 'apps/docs/src/content/docs', `${slug}.md`),
                join(REPO_ROOT, 'apps/docs/src/content/docs', `${slug}.mdx`),
                join(REPO_ROOT, 'apps/docs/src/content/docs', slug, 'index.md'),
                join(REPO_ROOT, 'apps/docs/src/content/docs', slug, 'index.mdx'),
            ];
            if (!candidates.some((c) => existsSync(c))) {
                errors.push(`${file}:${i + 1}: broken internal docs link "/${slug}/"`);
            }
        }
    }
}

if (errors.length > 0) {
    console.error(`[check-docs] Found ${errors.length} documentation drift issue(s):`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
}

console.log(
    `✓ Docs lint passed (${DOC_FILES.length} docs checked, ${codeEnvVars.size} env vars verified, ${knownNsids.size} lexicons indexed).`,
);
