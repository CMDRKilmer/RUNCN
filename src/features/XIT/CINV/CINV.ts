import CINV from './CINV.vue';

xit.add({
  command: 'CINV',
  name: '市场库存',
  description: '直接显示指定交易所或空间站的市场仓库库存，支持原生拖拽。',
  mandatoryParameters: '交易所或空间站代码',
  component: () => CINV,
  bufferSize: [450, 400],
});
