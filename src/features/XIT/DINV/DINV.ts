import DINV from './DINV.vue';

xit.add({
  command: 'DINV',
  name: '靠港飞船货舱',
  description: '直接显示已停靠飞船的库存，按窗口尺寸自动分屏，可按星球或空间站筛选。',
  optionalParameters: '星球或空间站代码',
  component: () => DINV,
  bufferSize: [640, 400],
});
