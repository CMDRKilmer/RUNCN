import CONTS from '@src/features/XIT/CONTS/CONTS.vue';

xit.add({
  command: ['CONTS', 'CONTRACTS'],
  name: '合同中心',
  description: '统一合同管理中心：总览、待办条件、运输、贷款、派系、合作方往来与合同起草。',
  optionalParameters: 'TAB',
  bufferSize: [860, 560],
  contextItems: () => [{ cmd: 'CONTS' }, { cmd: 'CONTD' }],
  component: () => CONTS,
});
