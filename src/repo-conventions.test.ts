import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
    if (
      [
        'node_modules',
        '.git',
        'dist',
        'dist-firefox',
        '.tmp',
        '.worktrees',
        'PROJECT_MEMORY.md',
        'MEMORY.md',
      ].includes(entry.name)
    ) {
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

describe('repository conventions', () => {
  it('imports every registered feature from its index', () => {
    const targets = [
      ['src/features/basic', 'src/features/basic/index.ts', 'features.add('],
      ['src/features/advanced', 'src/features/advanced/index.ts', 'features.add('],
      ['src/features/XIT', 'src/features/XIT/index.ts', 'xit.add('],
    ] as const;

    for (const [dir, indexFile, marker] of targets) {
      const index = readFileSync(join(repoRoot, indexFile), 'utf8');
      const registered = readdirSync(join(repoRoot, dir))
        .filter(f => /\.(ts|tsx)$/.test(f) && !f.endsWith('.test.ts') && f !== 'index.ts')
        .filter(f => readFileSync(join(repoRoot, dir, f), 'utf8').includes(marker));
      const missing = registered.filter(f => !index.includes(`./${f.replace(/\.(ts|tsx)$/, '')}`));
      expect(missing, `${dir} files missing from ${indexFile}`).toEqual([]);
    }
  });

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
      const matches = text.match(/docs\/[A-Za-z0-9_./-]+\.(md|csv)/g) ?? [];
      for (const match of matches) {
        if (!existsSync(join(repoRoot, match))) {
          broken.push(`${file}: ${match}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
