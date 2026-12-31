import REPD from '@src/features/XIT/REPD/REPD.vue';

xit.add({
  command: ['REPD', 'RDU'],
  name: '维修到期',
  description: '按基地列出维修到期状态、账单与每日等待成本，数据全部取自游戏客户端。',
  // 左右两栏默认各约 380px；按两栏、间隙和游戏窗体边距收窄窗口宽度。
  bufferSize: [810, 520],
  component: () => REPD,
});
