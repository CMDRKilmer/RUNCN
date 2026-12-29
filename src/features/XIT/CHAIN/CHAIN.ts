import CHAIN from './ui/CHAIN.vue';

xit.add({
  command: 'CHAIN',
  name: '产业链规划',
  description:
    '以最终目标产物规划多基地产业链（单许可填满、同商会/原矿处理合并、全局均利门槛、库存周期与 STO、自动推荐星球）。',
  optionalParameters: '目标物料代码',
  component: () => CHAIN,
  bufferSize: [960, 660],
});
