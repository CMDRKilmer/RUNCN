import WINV from './WINV.vue';

xit.add({
  command: 'WINV',
  name: '星球租用仓库',
  description: '列出星球租用仓库，或使用星球代码直接打开指定仓库库存。',
  optionalParameters: '星球代码',
  component: () => WINV,
  bufferSize: [400, 300],
});
