// Builds the standalone MCP server bundle (mcp/dist/index.js) as part of the
// root extension build, so the extension protocol version and the MCP server
// never drift apart again.
// Usage: node scripts/build-mcp.mjs (or: pnpm run build:mcp).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mcpDir = path.join(repoRoot, 'mcp');
const isWindows = process.platform === 'win32';

function run(args, label) {
  // On Windows pnpm is a .cmd shim, which requires a shell; passing the whole
  // command as one string avoids Node's DEP0190 args+shell deprecation warning.
  const result = isWindows
    ? spawnSync(`pnpm ${args.join(' ')}`, { cwd: mcpDir, stdio: 'inherit', shell: true })
    : spawnSync('pnpm', args, { cwd: mcpDir, stdio: 'inherit' });
  if (result.error) {
    console.error(`[build-mcp] ${label} failed: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[build-mcp] ${label} failed (exit ${result.status ?? 'unknown'}).`);
    process.exit(result.status ?? 1);
  }
}

// Check a direct build dependency rather than just the node_modules directory:
// developers who already had mcp/node_modules from before esbuild was added
// would otherwise skip the install and fail inside scripts/bundle.mjs.
if (!existsSync(path.join(mcpDir, 'node_modules', 'esbuild'))) {
  console.log('[build-mcp] mcp/node_modules incomplete, installing dependencies...');
  run(['install', '--frozen-lockfile'], 'pnpm install');
}

run(['run', 'build'], 'pnpm build');

const bundle = path.join(mcpDir, 'dist', 'index.js');
if (!existsSync(bundle)) {
  console.error('[build-mcp] Build finished but mcp/dist/index.js is missing.');
  process.exit(1);
}
console.log('[build-mcp] MCP server bundle built: mcp/dist/index.js');
