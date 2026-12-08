// Runs the CI-safe regression and contract verification scripts.
// Usage: pnpm run verify:ci (or: node scripts/run-ci-checks.mjs).
// Exit 0 = all scripts passed; exit 1 = one or more scripts failed or timed out.
// Scope: only deterministic, zero-network, zero-.tmp scripts that enforce exit codes.
// Scripts needing CLI exports, broken loader mappings, or manual-only printouts are excluded.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptTimeoutMs = 120_000;

const ciScripts = [
  'test-bpc-inventory.mjs',
  'test-bpc-totals.mjs',
  'test-cbuy-deduction.mjs',
  'test-ftc-balance.mjs',
  'test-govh-model.mjs',
  'test-ship-condition.mjs',
  'test-tab-order.mjs',
  'verify-chain-fit-priority.mjs',
  'verify-chain-flight-time.mjs',
  'verify-fleet-contracts.mjs',
  'verify-formula-endpoint.mjs',
  'verify-formula-gateway-endpoint.mjs',
  'verify-formula-mixed-shapes.mjs',
  'verify-formula-route.mjs',
  'verify-ftc-balance-degenerate.mjs',
  'verify-ftc-formula.mjs',
  'verify-ftc-input-consistency.mjs',
  'verify-ftc-nearby-fuels.mjs',
  'verify-ftc-route-key.mjs',
  'verify-ftc-slider-cache.mjs',
  'verify-ftc-value-option.mjs',
  'verify-fuel-average.mjs',
  'verify-gateway-loader.mjs',
  'verify-govh-cache.mjs',
  'verify-native-route-btf.mjs',
  'verify-native-route-settings.mjs',
  'verify-news.mjs',
  'verify-plan-comparison.mjs',
  'verify-pli-cogc-label.mjs',
  'verify-psearch-jumps.mjs',
  'verify-real-flight.mjs',
  'verify-sfc-formula-plan.mjs',
  'verify-theme-palette.mjs',
];

const failures = [];
let passed = 0;

for (const name of ciScripts) {
  const scriptPath = path.join(repoRoot, 'scripts', name);
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, ['--experimental-strip-types', scriptPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: scriptTimeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);

  if (result.status === 0 && !result.error) {
    passed++;
    console.log(`PASS ${name} (${elapsed}s)`);
    continue;
  }

  const reason = result.error
    ? result.error.message
    : result.signal !== null
      ? `signal ${result.signal}`
      : `exit ${result.status}`;
  failures.push({ name, reason });
  console.error(`FAIL ${name} (${reason}, ${elapsed}s)`);
  if (result.stdout) {
    console.error(result.stdout.trimEnd());
  }
  if (result.stderr) {
    console.error(result.stderr.trimEnd());
  }
}

if (failures.length > 0) {
  console.error(`FAIL ${passed}/${ciScripts.length} (${failures.length} failed)`);
  process.exitCode = 1;
} else {
  console.log(`PASS ${passed}/${ciScripts.length}`);
}
