// 注册 XIT BMAT 命令（建材购买表）。
import BMAT from '@src/features/XIT/BMAT/BMAT.vue';

xit.add({
  command: 'BMAT',
  name: parameters => {
    const planet = parameters[0]?.trim().toUpperCase();
    return planet ? `建材购买表 - ${planet}` : '建材购买表';
  },
  description:
    '从 JH 已保存的基地计划读取建材需求，统计每种建材在各 CX 交易所的买入价，给出各交易所总价与最优混合采购成本。默认扣除四家 CX 仓库已有建材，已满足的建材不再列出。',
  optionalParameters: '星球编码。带编码时自动选中该星球最近保存的基地计划。',
  contextItems: () => [{ cmd: 'XIT JH' }],
  // 新窗口默认尺寸：宽度要放下四张交易所卡片与明细表，高度按常见的 17 种建材。
  bufferSize: [900, 500],
  component: () => BMAT,
});
