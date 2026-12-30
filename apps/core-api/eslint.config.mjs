import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";
import antiphonyRules from "../../eslint-rules/index.mjs";

/**
 * ESLint config for `@antiphony/core-api`.
 *
 * The central rule is the **dependency arrow invariant**: core-api imports
 * from `@antiphony/core` and `@phonicfactory/antiphony-shared` only. There used to be a
 * carve-out here for Firebase Admin, on the grounds that core-api was the
 * Firebase-wired deployment of core; it is not wired to Firebase any more, and
 * the dependency is gone from the tree, so the exception went with it.
 *
 * `antiphony/no-success-envelope-extras` enforces the envelope contract —
 * only `data` is allowed alongside `success: true` in `c.json` object
 * literals. See `eslint-rules/no-success-envelope-extras.mjs`.
 *
 * `antiphony/no-bare-zod-url` bans `z.string().url()` in schemas. Route-local
 * codecs live here as well as in `packages/shared`, so the rule is on in both
 * — a scheme-unchecked URL is no safer for being declared next to its route.
 */
export default [
    {
        ignores: ["dist/", "node_modules/"],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        plugins: {
            "antiphony": antiphonyRules,
        },
        languageOptions: {
            globals: {
                ...globals.node,
            },
        },
        rules: {
            "no-restricted-imports": ["error", {
                patterns: [
                    {
                        group: [
                            "@/*",
                            "apps/web/*",
                            "apps/mobile/*",
                            "../../apps/web/**",
                            "../../apps/mobile/**",
                        ],
                        message: "core-api must not import from apps/web or apps/mobile. Dependency arrow: clients → core ← hosted.",
                    },
                ],
            }],
            "antiphony/no-success-envelope-extras": "error",
            "antiphony/no-bare-zod-url": "error",
            "@typescript-eslint/no-explicit-any": "warn",
            "@typescript-eslint/no-unused-vars": [
                "warn",
                {
                    argsIgnorePattern: "^_",
                    varsIgnorePattern: "^_",
                    caughtErrorsIgnorePattern: "^_",
                },
            ],
        },
    },
    {
        files: [
            "src/adapters/inbound/audio-*.ts",
            "src/adapters/inbound/remote-post-operations.ts",
            "src/adapters/inbound/rest/**/*.ts",
            "src/adapters/inbound/xrpc/audio-core.ts",
            "src/adapters/inbound/xrpc/helpers.ts",
            "src/adapters/inbound/xrpc/errors.ts",
            "src/adapters/outbound/**/*.ts",
            "src/lib/**/*.ts",
            "src/middleware/**/*.ts",
            "src/ports/**/*.ts",
        ],
        ignores: ["**/*.test.ts", "**/testing/**/*.ts"],
        rules: {
            "no-restricted-imports": ["error", {
                patterns: [
                    {
                        group: [
                            "@/*",
                            "apps/web/*",
                            "apps/mobile/*",
                            "../../apps/web/**",
                            "../../apps/mobile/**",
                        ],
                        message: "core-api must not import from apps/web or apps/mobile. Dependency arrow: clients → core ← hosted.",
                    },
                    {
                        group: [
                            "**/appview",
                            "**/appview/**",
                            "@antiphony/core/appview",
                            "@antiphony/core/appview/**",
                        ],
                        message: "Layer 1 (flat core audio) must not import from Layer 2 (appview/). Dependency arrow: appview -> Layer 1.",
                    },
                ],
            }],
        },
    },
];
