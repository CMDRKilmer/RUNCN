import RECIPE from './RECIPE.vue';

xit.add({
  command: 'RECIPE',
  name: '多级配方拆料',
  description: '按目标数量展开生产配方，合并外购物料并打开 CBUY。',
  optionalParameters: '物料代码',
  component: () => RECIPE,
  bufferSize: [700, 520],
});
