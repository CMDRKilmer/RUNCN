// 注册 XIT BMAT 命令（物料比价表）。
import BMAT from '@src/features/XIT/BMAT/BMAT.vue';

xit.add({
  command: 'BMAT',
  name: parameters => {
    const planet = parameters[0]?.trim().toUpperCase();
    return planet ? `物料比价表 - ${planet}` : '物料比价表';
  },
  description:
    '从 JH 已保存的基地计划读取建材或补给需求，统计每种物料在各 CX 交易所的买入价，给出各交易所总价与最优混合采购成本。默认扣除四家 CX 仓库已有物料，已满足的物料不再列出。',
  optionalParameters: '星球编码。带编码时自动选中该星球最近保存的基地计划。',
  contextItems: () => [{ cmd: 'XIT JH' }],
  // 新窗口默认尺寸：宽度要放下四张交易所卡片与明细表，高度按常见的 17 种物料。
  bufferSize: [900, 500],
  component: () => BMAT,
});
