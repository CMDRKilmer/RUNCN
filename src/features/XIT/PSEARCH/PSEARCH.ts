// 注册 XIT PSEARCH 命令（行星搜索）。
import PSEARCH from '@src/features/XIT/PSEARCH/PSEARCH.vue';

xit.add({
  command: 'PSEARCH',
  name: '行星搜索',
  description:
    '按地表 / 环境 / 肥沃度 / COGC 项目 / 现有设施 / 资源日产筛选星球，挑一颗开新基地；点行星直接带参数打开 XIT BPLAN，并可一键进入 BMAT / IND / JH。数据来自 PRUNplanner 公开索引（缓存 12 小时），不是游戏实时数据。',
  bufferSize: [980, 720],
  component: () => PSEARCH,
});
