import BINV from './BINV.vue';

xit.add({
  command: 'BINV',
  name: '基地库存',
  description: '列出自有基地库存，或使用星球代码直接打开指定库存。',
  optionalParameters: '星球代码',
  component: () => BINV,
  bufferSize: [400, 300],
});
