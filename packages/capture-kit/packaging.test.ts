// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = fileURLToPath(new URL('.', import.meta.url));
const read = (p: string) => readFileSync(resolve(PKG_ROOT, p), 'utf8');

function buildEntries(): string[] {
    const block = read('tsdown.config.ts').match(/const entry = \[([\s\S]*?)\];/);
    if (!block) throw new Error('could not find the tsdown `entry` array');
    return [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

describe('@phonicfactory/antiphony-capture-kit packaging', () => {
    const pkg = JSON.parse(read('package.json')) as {
        main: string;
        module: string;
        types: string;
        exports: Record<string, string | Record<string, Record<string, string>>>;
    };

    it('builds a tsdown entry for every subpath in package.json#exports', () => {
        const entries = buildEntries();
        const subpaths = Object.keys(pkg.exports).filter((k) => k !== './package.json');
        expect(subpaths.length).toBeGreaterThan(0);

        const missing = subpaths
            .map((subpath) => (subpath === '.' ? 'index.ts' : `${subpath.slice(2)}.ts`))
            .filter((entry) => !entries.includes(entry));

        expect(missing, `subpaths missing from tsdown.config.ts entry array: ${missing.join(', ')}`).toEqual([]);
    });

    it('emits every dist file referenced by main, module, types, and exports', () => {
        const targets = new Set<string>([pkg.main, pkg.module, pkg.types]);
        for (const [subpath, spec] of Object.entries(pkg.exports)) {
            if (subpath === './package.json' || typeof spec === 'string') continue;
            for (const condition of Object.values(spec)) {
                for (const filePath of Object.values(condition)) {
                    targets.add(filePath);
                }
            }
        }

        const missing = [...targets].filter((rel) => !existsSync(resolve(PKG_ROOT, rel)));
        expect(missing, `missing built dist files (run npm run build -w @phonicfactory/antiphony-capture-kit): ${missing.join(', ')}`).toEqual([]);
    });
});
