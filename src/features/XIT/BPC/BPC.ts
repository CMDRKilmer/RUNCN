import BPC from './BPC.vue';

xit.add({
  command: 'BPC',
  name: '造船蓝图成本',
  description:
    '读取造船蓝图物料清单，统计每种配件在全部 CX 交易所的买入价，给出各交易所总价与最优混合采购成本。默认扣除四家 CX 仓库已有机件，已满足的配件不再列出。支持造船采购和升级采购：升级采购按现有舰船当前蓝图与新蓝图 BOM 的正差额列出需要补的物料；现有舰船列出全部本地舰船（含航行中），目标新蓝图遵循 BLU 隐藏设置；只读蓝图数据，不进入 SHY、不触发升级锁定。',
  contextItems: () => [{ cmd: 'BLU' }, { cmd: 'SHYP' }],
  // 与 XIT CBUY 同步：4 张交易所卡片（132px × 4 + 3 个 6px 间距 ≈ 546px）
  // 排成一行不折行，金额也能完整显示。
  bufferSize: [700, 560],
  component: () => BPC,
});
