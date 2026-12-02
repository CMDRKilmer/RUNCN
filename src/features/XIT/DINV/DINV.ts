import DINV from './DINV.vue';

xit.add({
  command: 'DINV',
  name: '靠港飞船货舱',
  description: '显示已停靠及目的地在途飞船的原生货舱，按窗口尺寸自动分屏，支持原生拖拽和地点筛选。',
  optionalParameters: '星球或空间站代码',
  component: () => DINV,
  bufferSize: [640, 400],
});
