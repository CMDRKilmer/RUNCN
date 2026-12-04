# 统一财务组件（XIT FIN）

状态：已实现。

## 目标

- 一个窗口 `XIT FIN`，一个数据模型 `FinanceModel`，整合游戏原生会计数据与扩展估值数据。
- 每个金额带来源标签，原生与估值冲突时按固定规则对账。
- 已发生数据与预测数据在界面上明确分开。

## 非目标

- 不折算货币：各货币（AIC/CIS/ICA/NCC）分别显示，不换汇。
- 不保留旧命令别名：`FINBS`、`FINIS`、`FINCH`、`FINPR` 直接删除。
- 不改动游戏原生 `FIN` / `FINIS` / `FINLA` 面板（`finla-more-columns` 除外，见迁移）。
- 不新增主动请求类型：仍只用现有 `ACCOUNTING_GET_BALANCES`，且由用户动作或现有预热触发。

## 现状（实现前）

| 位置 | 内容 |
|---|---|
| `src/infrastructure/prun-api/data/accounting-periods.ts` | 原生 `ACCOUNTING_BALANCES`：期间 → 科目余额；收入/支出科目余额即当期发生额 |
| `src/infrastructure/prun-api/data/balances.ts` | 原生 `ACCOUNTING_CASH_BALANCES` + `BOOKINGS`；含公司/政府上下文隔离与现金快照 |
| `src/core/balance/*` | 扩展估值：库存、在制品、建筑净值、飞船、应收应付、CX 存款等 |
| `src/core/balance/balance-sheet-summary.ts` | 汇总与比率（速动、负债、清算价值） |
| `src/core/accounting/account-labels.ts` | 科目号 → 中文名、分区、支出分组 |
| `src/store/user-data-balance.ts` | 本地历史 `balanceHistory`（V1、V2 数组格式） |
| `src/features/XIT/FIN`、`FINBS`、`FINIS`、`FINCH` | 现有页面，各取各的数据 |
| `src/features/XIT/FIN/FINPR.vue` + `core/profitability` | 按基地的日利润**估算** |
| `src/features/XIT/FIN/CashCalendar.vue` | 基于合同条件的 7 日现金预测 |

问题：同一指标（权益、利润）在不同页面口径不同；页面各自订阅数据；上下文隔离在两个 store 重复实现；历史只存估值快照。

## 设计

### 数据层 `src/core/finance/`

| 文件 | 职责 |
|---|---|
| `sources/native.ts` | 包装 `accountingPeriods`、`balancesStore`、`BOOKINGS`，输出 `NativeLedger`（期间 × 科目 type × 货币）。公司/政府上下文隔离只在此实现一次 |
| `sources/derived.ts` | 包装 `balance-sheet-live` 及 `core/balance/*`，输出估值项 |
| `reconcile.ts` | 合并两源，见下表；差异超阈值打 `mismatch` 标记 |
| `model.ts` | 对外 API：`statement(period, kind)`、`cash()`、`ratios()`、`trend()`；返回 `Figure` |
| `history.ts` | 历史快照 V3，兼容读取 V1/V2 |

```ts
type Source = 'native' | 'derived' | 'merged';
interface Figure {
  value: number | undefined; // undefined = 缺数据，显示 —，绝不当 0
  source: Source;
  mismatch?: { native: number; derived: number };
}
```

### 对账规则（已确认）

| 项目 | 取值来源 |
|---|---|
| 现金、存款类现金、应收应付 | 原生 |
| 库存、在制品、建筑净值、飞船、无形资产 | 扩展估值 |
| 收入、支出（利润表） | 原生 |

同一项两边都有值且差异超过阈值时，取上表来源，并在界面显示来源徽标与差异提示。阈值在 `reconcile.ts` 中：`|native − derived| > max(1, 0.005 × |native|)` 记为 `mismatch`，实现后按实测再调。偏好来源没有数据时不回退到另一源，结果是 `undefined`（显示 —）。

### 界面：`XIT FIN`

一个窗口：吸顶工具栏（期间选择器 ·「刷新数据」· 更新时间 · 两源不一致数 · 图例）+ 分组标签条 + 单一滚动内容区，只挂载当前标签。具体排版与响应式规则以 `docs/spec/finance-layout.md` 为准；本节只约束内容归属。刷新由用户点击触发，沿用 `requestAccountingPeriods(true)`。

`XIT FIN <标签>` 直达某个标签（`OVERVIEW` / `BS` / `IS` / `TREND` / `OPS` / `CAL`），标签选择存 `useTileState` 。`XIT FIN TREND <图表标识>` 打开只含该图表的独立窗口（资产负债表每行的图表按钮、饼图点击都走这条）。旧命令 `FINBS` / `FINIS` / `FINCH` / `FINPR` 已删除。

| 分组 | 标签 | 内容 | 来源页面 |
|---|---|---|---|
| 已发生 | 概览 | 结论卡（权益/总资产/总负债）、比率条、分币种现金、资产分布、按地点排名、来源圆点 | FIN 上半部分、FINLA 补列逻辑 |
| 已发生 | 资产负债表 | 流动/非流动，可展开到地点，当前 / 上周 / 再上周对比 | FINBS |
| 已发生 | 利润表 | 按期间，支出分组可折叠，底部「已入账 vs 估算」对照卡 | FINIS |
| 已发生 | 趋势 | 折线、饼图 | FINCH |
| 预测 | 经营 | 按基地日利润估算，页首估算横幅 | FINPR |
| 预测 | 现金日历 | 7 日现金预测、7 日最低预计余额 | `CashCalendar` |

### 口径规则

- 金额一律不换汇：现金按货币分列；其余指标（资产、负债、权益、利润）是各货币金额直接相加的单一数字，与现有页面保持一致。
- 利润分两个名称：**已入账利润**（原生）、**估算日利润**（模型）。禁止再用裸「利润」。
- 「估算日利润」只有一个实现：`core/finance/model.ts` 的 `estimatedDailyProfit()`；经营页与利润表对照行都读它，不各算一套。
- 缺数据显示 `—`；缺期保持 `undefined`，不算成零利润。
- 显示向下取整（含负数），与原生一致；内部保留原始小数。合计对原值求和后再取整，不逐项取整相加。
- 数字格式用用户 locale（已有 `formatCurrency` 等）。
- 「经营」标签页首固定说明：模型估算，不是已入账数据。
- 对照行：已入账利润 vs 估算日利润，只并排展示，不解释差额。期间天数：`ACCOUNTING_BALANCES` 不带时间戳也不带期间长度，`BOOKINGS` 的 `time` 只在原生 FIN 打开时才推送，因此无法得出期间天数——结论是不乘天数，只并排显示两个数。

### 历史记录 V3

- 新增 `UserData.BalanceSheetDataV3`：估值快照字段（沿用 V2 顺序）+ 原生期间摘要（期间号、已入账收入、已入账支出）。
- `period = 0` 表示这次快照没有关联会计期间，此时 `revenue` / `expense` 无意义，读方必须先判 `period`。
- V1/V2 保持可读；写入一律用 V3。
- 迁移与 `trackBalanceHistory` 逻辑放在 `history.ts`；`user-data-balance.ts` 对旧调用方保持导出兼容直至旧页面删除。

## 落地顺序

每步独立可验证，完成后运行 `pnpm run compile` 与 `pnpm run lint`。

1. `core/finance`：数据源、对账、`model.ts`，不改界面。
2. 窗口骨架 + 概览 + 利润表。
3. 迁移资产负债表与趋势。
4. 并入经营、现金日历，加对照行。
5. 历史记录 V3 与迁移。
6. 删除旧命令与页面（`FINBS`、`FINIS`、`FINCH`、`FINPR`），迁移 `finla-more-columns` 所用的 `currentAssets` 逻辑（该特性本身是原生 FINLA 增强，保留），同步更新 `docs/`。（已完成）

## 验收

- 所有财务页面的同名指标（权益、总资产、现金、已入账利润）数值一致。
- 利润表数字与原生 FINIS 一致（向下取整规则）。
- 公司/政府视图切换后不串数据；政府视图不显示公司会计数据。
- 缺数据时显示 `—`，无 `NaN`、无假 0。
- 旧命令不再注册；`docs/` 与注释中无旧命令的现行描述。
- 历史 V1/V2 数据仍能在趋势中显示。
- `pnpm run compile`、`pnpm run lint` 通过。

## 风险与开放问题

- 期间天数未知：日志里只有连续整数期间号（P47），没有时间戳或长度。
- 已实测的原生科目结构：
  - `accountCategory` 实际取值见 `LIQUID_ASSETS`（现金：`accountType` 1800，子账户 1801=AIC、1805=ICA）、`CURRENT_ASSETS`（库存 1000）、`EXPENSES`（燃料 5010）。还没有负债类样本，负债的 `category` 与 type 号都未知。
  - `ACCOUNTING_BOOKINGS` 推的是单笔记账（带 `period`、`time`），不是余额表；余额表 `ACCOUNTING_BALANCES` 只在打开原生会计窗口时下发。
  - `ACCOUNTING_CASH_BOOKINGS` 是现金流水列表（实测 140 条），每条带 `balance`，末条即各货币当前现金；`balances` store 在原生快照未下发时用它兜底，所以没开过原生窗口也能拿到现金。
- 因此应收应付仍只接估值侧；接入原生前需要一份带应付/借款记录的日志。
- 现金对账两侧同口径：原生现金余额 vs 估值侧 `derived.cash`（同样只含现金余额）。CX/FX 存款与 MM 材料只在 `cashAndCashEquivalents` 合计里出现，不参与现金对账，否则存款差额会一直被报成 mismatch。
- 删除旧命令会让用户已保存的屏幕布局里的 `FINBS` 等 tile 失效，属于 Breaking Changes；发布说明由维护者在合并前补写。
- 政府视图下服务器不推公司会计数据，沿用现有 `snapshot` 兜底，不扩展。

