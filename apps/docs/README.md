# Antiphony Documentation

This directory (`@antiphony/docs`) contains the source for the [Antiphony](https://docs.antiphony.dev) documentation site, built with [Astro Starlight](https://starlight.astro.build/). It deploys to the **`antiphony-docs` Cloudflare Worker** (static assets) at `docs.antiphony.dev`.

## Local development

From the repo root:

```bash
npm install
npm run dev -w @antiphony/docs      # local dev server at localhost:4321
npm run build -w @antiphony/docs    # production build to apps/docs/dist/
npm run preview -w @antiphony/docs  # preview the production build locally
```

## Structure

```
.
├── public/                         # static assets
├── src/
│   ├── assets/
│   └── content/docs/               # the docs pages (.md / .mdx)
├── astro.config.mjs                # site config + sidebar
└── package.json
```

Starlight serves every `.md`/`.mdx` under `src/content/docs/` as a route based
on its file path. The canonical API contract lives in `src/content/docs/lexicons/`,
whose reference page is generated directly from `lexicons/dev/antiphony/**/*.json`
at build time.

## Deploy

Deployed as a Cloudflare Workers static-assets site using root `wrangler.jsonc` (`antiphony-docs` Worker). Deploys are automated via `.github/workflows/deploy-docs.yml`, gated on CI completion.
