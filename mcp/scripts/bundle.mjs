// Bundles the MCP server (mcp/src/index.ts) together with its runtime
// dependencies (@modelcontextprotocol/sdk, ws, zod) into a single
// self-contained ESM file: mcp/dist/index.js.
//
// Why: previously mcp/dist was a plain tsc output that required
// `cd mcp && pnpm install && pnpm build` to stay in sync with the extension.
// When the extension protocol version was bumped (1 -> 2) the stale dist kept
// answering with the old version and the bridge rejected the handshake. The
// bundle is rebuilt by the root `pnpm build` (scripts/build-mcp.mjs) so both
// sides always ship the same protocol version.
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await build({
  entryPoints: [path.join(mcpRoot, 'src/index.ts')],
  outfile: path.join(mcpRoot, 'dist/index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // ws optionally requires these native accelerators; they are not needed and
  // ws falls back to pure JS when they are absent.
  external: ['bufferutil', 'utf-8-validate'],
  // Some bundled CJS dependencies use bare `require(...)`; provide it for ESM.
  banner: {
    js: "import { createRequire as __rprunCreateRequire } from 'node:module';const require = __rprunCreateRequire(import.meta.url);",
  },
  // Keep bundled third-party license notices (ws/zod/@modelcontextprotocol/sdk
  // are MIT/ISC); 'eof' appends them as a comment block at the end of the file.
  legalComments: 'eof',
  logLevel: 'info',
});
