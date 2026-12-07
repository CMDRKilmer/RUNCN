import SELL from '@src/features/XIT/SELL/SELL.vue';
import { initDragImport } from '@src/features/XIT/SELL/drag-import';

initDragImport();

xit.add({
  command: 'SELL',
  name: '批量售卖',
  description: '读取四大交易所 CX 仓库库存，批量挂单或填单售卖。',
  component: () => SELL,
  // 默认 450 太窄：名称列要留 6 个汉字，加上售卖数量 / 挂单排名两个输入框，
  // 再放「仓库数量 / 自动价格 / 预计入账」三列表头，450 宽会把它们全挤成两行。
  // 加宽 30px 到 480，高度沿用尺寸表默认值（玩家自己调过的高度不会被这里覆盖）。
  bufferSize: [480, 550],
});
