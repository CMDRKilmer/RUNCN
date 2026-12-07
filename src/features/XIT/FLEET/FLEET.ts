import FLEET from '@src/features/XIT/FLEET/FLEET.vue';

xit.add({
  command: ['FLEET', 'BS', 'STO', 'INV', 'STORAGE', 'BSN', 'BASEALIAS'],
  name: '基地管理',
  description: '基地综合管理面板：基地规划、产业链环线、库存总览、基地别名与分组配置。',
  component: () => FLEET,
  bufferSize: [860, 540],
});
