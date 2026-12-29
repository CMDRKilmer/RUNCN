import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Files excluded from repository-wide content scans.
const skippedEntries = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-firefox',
  '.tmp',
  '.worktrees',
  'CHANGELOG.md',
  'MEMORY.md',
  'PROJECT_MEMORY.md',
]);

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
    if (skippedEntries.has(entry.name)) {
      continue;
    }
    const rel = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(rel, files);
    } else if (/\.(ts|tsx|vue|mjs|md|csv|toml)$/.test(entry.name)) {
      files.push(rel);
    }
  }
  return files;
}

const IMPORT_RE = /(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g;

function resolveModule(
  fromFile: string,
  specifier: string,
  scopePrefix: string,
  isFileCache: Map<string, boolean>,
): string | undefined {
  let base: string;
  if (specifier.startsWith('.')) {
    base = resolve(dirname(fromFile), specifier);
  } else if (specifier.startsWith('@src/')) {
    base = resolve(repoRoot, 'src', specifier.slice('@src/'.length));
  } else {
    return undefined;
  }
  if (!base.startsWith(scopePrefix)) {
    return undefined;
  }
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.vue`, join(base, 'index.ts')];
  for (const candidate of candidates) {
    let isFile = isFileCache.get(candidate);
    if (isFile === undefined) {
      isFile = existsSync(candidate) && statSync(candidate).isFile();
      isFileCache.set(candidate, isFile);
    }
    if (isFile) {
      return candidate;
    }
  }
  return undefined;
}

function collectReachable(entry: string, scopeDir: string): Set<string> {
  const scopePrefix = resolve(scopeDir) + sep;
  const isFileCache = new Map<string, boolean>();
  const seen = new Set<string>();
  const queue = [resolve(entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(IMPORT_RE)) {
      const target = resolveModule(file, match[1], scopePrefix, isFileCache);
      if (target !== undefined) {
        queue.push(target);
      }
    }
  }
  return seen;
}

function collectRegisteredFiles(dir: string, marker: string): string[] {
  const result: string[] = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (skippedEntries.has(entry.name)) {
        continue;
      }
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (
        /\.(ts|tsx|vue)$/.test(entry.name) &&
        !/\.test\.|\.d\.ts$/.test(entry.name) &&
        entry.name !== 'index.ts' &&
        readFileSync(full, 'utf8').includes(marker)
      ) {
        result.push(full);
      }
    }
  };
  visit(resolve(repoRoot, dir));
  return result;
}

describe('repository conventions', () => {
  it('loads every registered feature from its index', () => {
    const targets = [
      ['src/features/basic', 'src/features/basic/index.ts', 'features.add('],
      ['src/features/advanced', 'src/features/advanced/index.ts', 'features.add('],
      ['src/features/XIT', 'src/features/XIT/index.ts', 'xit.add('],
    ] as const;

    for (const [dir, indexFile, marker] of targets) {
      const reachable = collectReachable(join(repoRoot, indexFile), join(repoRoot, dir));
      const missing = collectRegisteredFiles(dir, marker)
        .filter(file => !reachable.has(file))
        .map(file => relative(repoRoot, file).replace(/\\/g, '/'));
      expect(missing, `${dir} files not loaded from ${indexFile}`).toEqual([]);
    }
  });

  it(
    'blocks feature imports from core and infrastructure in eslint config',
    { timeout: 30000 },
    async () => {
      const configs = (await import('../eslint.config.mjs')).default as Array<{
        rules?: Record<string, unknown>;
      }>;
      const restricted = configs.find(entry => entry.rules?.['no-restricted-imports']);
      expect(restricted).toBeDefined();
      const config: Linter.Config = {
        files: ['**/*.ts'],
        languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
        rules: {
          'no-restricted-imports': restricted!.rules!['no-restricted-imports'] as Linter.RuleEntry,
        },
      };
      const linter = new Linter();
      const imports = [
        "import { a } from '@src/features';",
        "import { b } from '../features';",
        "import { c } from '@src/features/XIT/FLEET/chain-plan-core';",
        "import { d } from '../features/basic/parse-safe-image';",
      ];
      const messages = linter.verify(imports.join('\n'), config, { filename: 'src/core/probe.ts' });
      expect(messages.map(message => `${message.ruleId}:${message.line}`)).toEqual(
        imports.map((_, index) => `no-restricted-imports:${index + 1}`),
      );
      const clean = linter.verify(
        "import { a } from '@src/core/profitability';\nexport const x = a;\n",
        config,
        { filename: 'src/core/probe.ts' },
      );
      expect(clean).toEqual([]);
    },
  );

  it('documents usage in every verify regression script', () => {
    const scripts = readdirSync(join(repoRoot, 'scripts')).filter(
      f => f.startsWith('verify-') && f.endsWith('.mjs'),
    );
    const missing = scripts.filter(f => {
      const head = readFileSync(join(repoRoot, 'scripts', f), 'utf8')
        .split('\n')
        .slice(0, 50)
        .join('\n');
      return !/usage|用法/i.test(head);
    });
    expect(missing).toEqual([]);
  });

  it('references only existing docs paths', { timeout: 30000 }, () => {
    const broken: string[] = [];
    for (const file of walk('.')) {
      const text = readFileSync(join(repoRoot, file), 'utf8');
      const matches =
        text.match(/(?:(?:docs|guides)\/|\.\.?\/)[A-Za-z0-9_./-]+\.(?:md|csv)/g) ?? [];
      for (const match of matches) {
        const target =
          match.startsWith('docs/') || match.startsWith('guides/')
            ? join(repoRoot, match)
            : resolve(dirname(join(repoRoot, file)), match);
        if (!existsSync(target)) {
          broken.push(`${file}: ${match}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
