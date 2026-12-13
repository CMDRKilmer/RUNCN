import FX from '@src/features/XIT/FX/FX.vue';
import { resolvePair } from '@src/features/basic/fxpo-order-book/pairs';

xit.add({
  command: ['FX', 'FOREX'],
  // 带参数时（`FX NCC`，右下角余额点进来的那种）标题带上方向，方便同时开四块。
  // 用 resolvePair 归一，标题里的市场必须与 ExchangeSwap 实际打开的 FXPO 一致。
  name: parameters => (parameters.length === 0 ? '换汇' : `换汇 ${resolvePair(parameters)}`),
  description: '通过两笔 CMK 合同实现币种互转（BUY CMK + SELL CMK，按序创建并自动填表）。',
  contextItems: () => [{ cmd: 'XIT CONTD' }, { cmd: 'CONTD' }],
  component: () => FX,
  bufferSize: [550, 450],
});
