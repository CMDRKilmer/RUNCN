// 测试用模块解析替身（Node module.register 钩子），服务 scripts/verify-plan-comparison.mjs。
//
// 只替换 cxStore / exchangesStore / materialsStore；其余 PLAN 模块全部运行真实实现。
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveTsRelative } from './resolve-ts-relative.mjs';

const STUB = new URL('./plan-comparison-stub.mjs', import.meta.url).href;
const STUBBED = new Set([
  '@src/infrastructure/fio/cx',
  '@src/infrastructure/prun-api/data/exchanges',
  '@src/infrastructure/prun-api/data/materials',
]);

export function resolve(specifier, context, nextResolve) {
  if (STUBBED.has(specifier)) {
    return { url: STUB, format: 'module', shortCircuit: true };
  }
  if (specifier.startsWith('@src/')) {
    const ts = new URL('../../src/' + specifier.slice(5) + '.ts', import.meta.url);
    if (existsSync(fileURLToPath(ts))) {
      return { url: ts.href, shortCircuit: true };
    }
  }
  const relative = resolveTsRelative(specifier, context);
  if (relative !== undefined) {
    return { url: relative, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
