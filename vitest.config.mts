import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
import unimport from 'unimport/unplugin';

const srcDir = resolve(__dirname, 'src');

// Unit and property tests for pure modules. DOM-bound features stay covered by
// browser acceptance checks and scripts/verify-*.mjs.
export default defineConfig({
  resolve: {
    alias: {
      '@src': srcDir,
      '~': resolve(srcDir, 'assets'),
    },
  },
  plugins: [
    unimport.vite({
      presets: ['vue'],
    }),
  ],
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    benchmark: {
      include: ['src/**/*.bench.ts'],
    },
  },
});
