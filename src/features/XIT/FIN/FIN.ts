import FIN from '@src/features/XIT/FIN/FIN.vue';

xit.add({
  command: ['FIN'],
  name: '财务概览',
  description: '统一财务窗口：概览、资产负债表、利润表、趋势、经营估算与现金日历。',
  contextItems: () => [{ cmd: 'XIT SET FIN' }],
  component: () => FIN,
});
