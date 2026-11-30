import BINV from './BINV.vue';

xit.add({
  command: 'BINV',
  name: '基地库存',
  description: '直接显示指定星球的基地库存，如有租用仓库则同屏分屏显示，支持原生拖拽。',
  mandatoryParameters: '星球代码',
  component: () => BINV,
  bufferSize: [640, 400],
});
