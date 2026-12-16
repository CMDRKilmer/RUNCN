import HQUC from '@src/features/XIT/HQUC.vue';

xit.add({
  command: ['HQUC'],
  name: '总部升级计算器',
  description:
    '总部升级计算器。按升级区间列出所需材料与费用，「比价购买」把清单交给 XIT CBUY 比价采购，「生成ACT购买包」直接生成购买 + 转移到总部的 ACT 包。',
  component: () => HQUC,
});
