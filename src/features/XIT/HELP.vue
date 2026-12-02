<script setup lang="ts">
import PrunLink from '@src/components/PrunLink.vue';
import { castArray } from '@src/utils/cast-array';

const categoryMap: Record<string, string> = {
  // 经济与财务
  FIN: '经济与财务',
  FINPR: '经济与财务',
  FINBS: '经济与财务',
  FINCH: '经济与财务',
  FINIS: '经济与财务',
  ARB: '经济与财务',
  CINV: '经济与财务',
  CQ: '经济与财务',
  CXOS: '经济与财务',
  CXTS: '经济与财务',
  FXTS: '经济与财务',
  FX: '经济与财务',
  LMSCAN: '经济与财务',
  PROFIT: '经济与财务',
  SELL: '经济与财务',
  // 合同
  CONTS: '合同',
  CONTSS: '合同',
  CONTC: '合同',
  CONTFF: '合同',
  CONTGEN: '合同',
  LOAN: '合同',
  HAUL: '合同',
  // 生产与基地
  PROD: '生产与基地',
  BURN: '生产与基地',
  BURNGEN: '生产与基地',
  EXP: '生产与基地',
  PWARN: '生产与基地',
  WFOR: '生产与基地',
  REP: '生产与基地',
  GOVH: '生产与基地',
  BINV: '生产与基地',
  BSN: '生产与基地',
  FLEET: '生产与基地',
  FLT: '生产与基地',
  IND: '生产与基地',
  REPD: '生产与基地',
  RTWIZ: '生产与基地',
  WINV: '生产与基地',
  // 规划与计算
  BPLAN: '规划与计算',
  JH: '规划与计算',
  BMAT: '规划与计算',
  HQUC: '规划与计算',
  BPC: '规划与计算',
  CALC: '规划与计算',
  FTC: '规划与计算',
  PSEARCH: '规划与计算',
  RECIPE: '规划与计算',
  // 自动化
  ACT: '自动化',
  CART: '自动化',
  CBUY: '自动化',
  FLEETACT: '自动化',
  NX: '自动化',
  TRIGGER: '自动化',
  // 组织协作
  ORG: '组织协作',
  // 信息与工具
  CHAT: '信息与工具',
  ELEC: '信息与工具',
  MATS: '信息与工具',
  NOTE: '信息与工具',
  CMDL: '信息与工具',
  CMDS: '信息与工具',
  HEALTH: '信息与工具',
  GIF: '信息与工具',
  DEV: '信息与工具',
  DINV: '信息与工具',
  TODO: '信息与工具',
  // 系统与设置
  SET: '系统与设置',
  START: '系统与设置',
  HELP: '系统与设置',
  DNOT: '系统与设置',
  SORT: '系统与设置',
  // WEB 快捷方式
  PRUN: 'WEB 快捷方式',
  PROSPERITY: 'WEB 快捷方式',
  SHEET: 'WEB 快捷方式',
  PLANNER: 'WEB 快捷方式',
  MAP: 'WEB 快捷方式',
  YAPT: 'WEB 快捷方式',
  PRUNSTATS: 'WEB 快捷方式',
  WEB: 'WEB 快捷方式',
};

const categoryOrder = [
  '经济与财务',
  '合同',
  '生产与基地',
  '规划与计算',
  '自动化',
  '组织协作',
  '信息与工具',
  '系统与设置',
  'WEB 快捷方式',
];

// 这些命令的 name 是动态函数（带参数）或整句描述，分类表里只放短名。
const nameOverride: Record<string, string> = {
  BMAT: '建材购买表',
  CBUY: '购物车比价',
  CART: '购物车',
  BURN: '基地消耗',
  BURNGEN: '补给包生成',
  PROD: '生产概览',
  FX: '币种互转',
  SET: '设置',
  START: '介绍',
};

interface CommandEntry {
  cmd: string;
  aliases: string[];
  name: string;
  description: string;
  category: string;
}

const grouped = computed(() => {
  const map = new Map<string, CommandEntry[]>();
  for (const cat of categoryOrder) {
    map.set(cat, []);
  }

  for (const entry of xit.registry) {
    const commands = castArray<string>(entry.command);
    const cmd: string = commands[0];
    const aliases: string[] = commands.slice(1);
    const cat = categoryMap[cmd] ?? '其他';
    if (!map.has(cat)) {
      map.set(cat, []);
    }

    const override = nameOverride[cmd];
    let name: string;
    if (override !== undefined) {
      name = override;
    } else if (typeof entry.name === 'string') {
      name = entry.name;
    } else {
      // 动态名称 → 用命令标识
      name = entry.description.split('\n')[0] || cmd;
    }

    map.get(cat)!.push({ cmd, aliases, name, description: entry.description, category: cat });
  }
  return [...map.entries()].filter(([, list]) => list.length > 0);
});
</script>

<template>
  <h3 style="margin-bottom: 8px">入门指南</h3>
  <table class="helpTable guideTable">
    <thead>
      <tr>
        <th class="guideColA">我想要...</th>
        <th class="guideColB">命令</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>更改 Refined PrUn 设置。</td>
        <td><PrunLink command="XIT SET" /></td>
      </tr>
      <tr>
        <td>将功能集切换为基础/完整模式。</td>
        <td><PrunLink command="XIT SET FEAT" /></td>
      </tr>
      <tr>
        <td>禁用某个 Refined PrUn 功能。</td>
        <td><PrunLink command="XIT SET FEAT" /></td>
      </tr>
      <tr>
        <td>查看可用的 XIT 命令。</td>
        <td><PrunLink command="XIT CMDS" /></td>
      </tr>
      <tr>
        <td>导入 PMMG 设置。</td>
        <td><PrunLink command="XIT SET PMMG" /></td>
      </tr>
      <tr>
        <td>获取随机柯基犬 GIF。</td>
        <td><PrunLink command="XIT GIF CORGI" /></td>
      </tr>
    </tbody>
  </table>

  <h3 style="margin-top: 24px; margin-bottom: 8px">XIT 命令分类参考</h3>
  <template v-for="[category, commands] in grouped" :key="category">
    <h4 class="catTitle">{{ category }}</h4>
    <table class="helpTable">
      <thead>
        <tr>
          <th class="cmdCell">命令</th>
          <th class="nameCell">面板名称</th>
          <th class="descCell">描述</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="c in commands" :key="c.cmd">
          <td class="cmdCell">
            <PrunLink :command="'XIT ' + c.cmd">{{ c.cmd }}</PrunLink>
            <span v-if="c.aliases.length" class="alias">({{ c.aliases.join(', ') }})</span>
          </td>
          <td class="nameCell">{{ c.name }}</td>
          <td class="descCell"
            ><span class="desc">{{ c.description }}</span></td
          >
        </tr>
      </tbody>
    </table>
  </template>
</template>

<style scoped>
/* 统一所有帮助表格：固定列宽 + 统一字号/内边距，避免各分类间列宽跳动。 */
.helpTable {
  width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
}

.helpTable th {
  text-align: left;
  padding: 4px 6px;
  vertical-align: bottom;
}

.helpTable td {
  text-align: left;
  vertical-align: top;
  padding: 3px 6px;
  overflow-wrap: anywhere;
}

.helpTable .cmdCell {
  width: 16%;
}

.helpTable .nameCell {
  width: 13%;
}

.helpTable .descCell {
  width: 71%;
}

/* 分类小标题：与命令表拉开层次，并给一条细分隔线。 */
.catTitle {
  margin: 18px 0 6px;
  padding-bottom: 3px;
  font-size: calc(1em + 0.06em * var(--rp-font-enlargement));
  font-weight: 700;
  letter-spacing: 0.02em;
  border-bottom: 1px solid rgba(128, 128, 128, 0.35);
}

.guideTable .guideColA {
  width: 56%;
}

.guideTable .guideColB {
  width: 44%;
}

.helpTable .alias {
  color: #888;
  font-size: calc(0.9em + 0.1em * var(--rp-font-enlargement));
}

.helpTable .desc {
  color: #aaa;
  font-size: calc(0.9em + 0.1em * var(--rp-font-enlargement));
  line-height: 1.45;
}
</style>
