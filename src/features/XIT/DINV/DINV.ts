import DINV from './DINV.vue';

xit.add({
  command: 'DINV',
  name: '靠港飞船货舱',
  description: '列出已停靠飞船，可按星球或空间站筛选并打开独立货舱。',
  optionalParameters: '星球或空间站代码',
  component: () => DINV,
  bufferSize: [470, 300],
});
