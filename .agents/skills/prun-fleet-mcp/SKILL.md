---
name: prun-fleet-mcp
description: 通过 Refined PrUn MCP 查询玩家基地与 XIT FLEET 车队状态、规划单趟环线与闭环原生 RT 航线、管理原生 RT 航线与调度配置、计算并预览或执行出发地补给采购。触发词："FLEET 调度"、"规划航线"、"查询基地库存"、"基地消耗"、"BURN"、"生成原生 RT"、"管理 RT 航线"、"补给采购"、"PrUn MCP"。不用于修改插件源码、调试构建或操作非 FLEET 调度与基地查询类游戏功能。
---

# Refined PrUn FLEET MCP 操作指南

通过本地 MCP 桥接操作 Refined PrUn 的基地查询与 XIT FLEET 物流调度工具，完成只读侦察、航线规划、受控写操作与写后复核。

**核心原则：**

- **先读后写**：任何规划或变更前，先调用 `prun_status` 与只读查询工具获取实时游戏状态。
- **写前必确认**：所有写操作均涉及游戏内资产变动与 Prosperous Universe 服务条款（ToS）风险；调用写工具前必须展示变更摘要并经用户明确确认，严禁无人值守或高频自动化执行。
- **先备齐出发地库存再分配船只**：创建或指派船只到 RT 前必须校验出发地仓库库存；若 `shortfall` 非空，禁止分配船只（也不得私自传 `forceAssign: true` 绕过），必须先走补给采购流程。
- **高价补给必须汇报明细并暂停确认**：采购前必看 `pricing.highPriceItems`；若任意物料价格高于均价超过阈值（默认 `maxPremiumPercent: 20`，或工具返回 `PRICE_TOO_HIGH` / `pricing.requiresPriceConfirmation === true`），必须向用户清晰列出每项高价物料的**代码、采购数量、当前单价、预计总价（含币种）、参考均价与溢价比例**，通过 `AskUserQuestion` 等待用户决定「继续购买」、「修改 RT 航线」或「暂缓/取消」，严禁擅自传 `confirmHighPrice: true`。
- **严禁猜测参数**：飞船注册号/`shipId`、星球 `naturalId`/`siteId`、基地分组名、航线 `routeId`/`naturalId` 必须取自前序查询结果，不得凭空构造。

**交互规范：** 所有需要用户选择或确认的节点均使用 `AskUserQuestion`；需要用户在游戏页面手动操作的步骤使用引用块（blockquote）编号说明。

## 第 1 阶段：连接与前置检查

调用 `prun_status`（空参数 `{}`），根据返回结果分支处理：

**若 `connected === false` 且 `tokenConfigured === false`：** 告知用户 MCP 客户端缺少 `RPRUN_MCP_TOKEN`，请用户按以下步骤配置：

> 1. 在浏览器打开 Prosperous Universe（`https://apex.prosperousuniverse.com`）并确认 Refined PrUn 扩展已加载
> 2. 打开设置窗口 `XIT SET`，切换到 **MCP** 标签页
> 3. 开启 **启用 MCP 桥接**，点击 **复制** 获取 Token（或点击 **一键复制 MCP 客户端配置 JSON**）
> 4. 将 `RPRUN_MCP_TOKEN` 写入本地 MCP 客户端配置，重启 MCP Server 后回复继续

等待用户完成配置后重新调用 `prun_status`。

**若 `connected === false` 且 `tokenConfigured === true`：** 告知用户当前监听端口 `port`（默认 `24785`）未检测到扩展连接，请用户核对：

> 1. 确认游戏标签页 `https://apex.prosperousuniverse.com` 已打开且登录完成
> 2. 打开 `XIT SET -> MCP`，确认 **启用 MCP 桥接** 已开启
> 3. 核对 **本地端口** 与 MCP Server 的 `RPRUN_MCP_PORT` 一致，且 **鉴权 Token** 与 `RPRUN_MCP_TOKEN` 一致
> 4. 若页面显示「未连接」或「鉴权失败」，点击 **重连**（如 Token 不一致需先同步环境变量并重启 MCP Server）

等待用户回复后重新调用 `prun_status`。

**若 `connected === true` 但关键 `stores` 未就绪：** 检查 `stores` 下 `sites`、`storages`、`ships`、`flights`、`production`、`workforces`、`warehouses`、`materials`、`planets` 的 `fetched` 字段。

- 若目标任务所需的 store 中存在 `fetched === false`（或 `sites.count === 0` / `ships.count === 0` 但用户已有基地或飞船），告知用户游戏数据尚未同步完成：

> 1. 确认游戏已完全进入主界面（非登录/加载页）
> 2. 在游戏内打开对应窗口（如 `BS`、`SHP`、`INV`、`FLT`）触发数据拉取，等待数秒后回复继续

**若 `connected === true` 且 `allowWrite === false`：** 正常推进只读查询、航线规划与 `prun_fleet_purchase(mode: "plan" | "preview")`；若用户目标包含写操作，先完成规划与预览，到第 4 阶段再引导用户手动开启写权限。

## 第 2 阶段：只读侦察

按任务目标选择最小必要的只读调用，避免拉取冗余数据：

1. **查询基地信息** — 调用 `prun_get_bases`：
   - 仅关注特定基地时传 `siteId` 或 `planet`（支持星球名、`naturalId` 或基地别名，不区分大小写）。
   - 基地数量较多时，关闭无关维度（`includeProduction`、`includeWorkforce`、`includeBurn`、`includeStorage`，默认全为 `true`）以减少噪音。
   - 重点提取：`siteId`、`planetNaturalId`、`planetName`、`alias`、`groups`、`burn.minDaysLeft`、`burn.resupplyDays`、`burn.configuredProducts`、`storage.alarm` 与 `storage.items`。

2. **查询车队与调度全景** — 调用 `prun_fleet_get_state`：
   - 日常只读排查保持 `refreshRoutes: false`（默认），读取本地缓存并降低游戏服务端 socket 压力。
   - 出现以下场景且已开启写权限（`allowWrite: true`）时，可传 `refreshRoutes: true` 从游戏服务端拉取最新原生 RT 定义（未开启写权限时传 `refreshRoutes: true` 会返回 `WRITE_DISABLED`）：
     - 需要查看或核对线上实际存在的原生 RT 航线；
     - 即将执行 `prun_fleet_manage_route`（修改、分配、删除、更新配货）；
     - 写操作完成后的第 5 阶段终态校验。
   - 聚焦单船或单航线时传 `ship`（注册号、船名或 `shipId`）或 `routeId`（航线 ID 或 `naturalId`）。
   - 重点提取：
     - `config`：`baseGroups`、`baseProducts`、`baseAliases`、`shipsAtBase`、`burnSettings`、`nxFuelTargets`、`fleetTiles`。
     - `ships`：`id`、`registration`、`name`、`location`、`exchangeCode`、`assignedRoute`、`flight`（在飞状态）、`cargo`（`weightCapacity`/`freeWeight`/`volumeCapacity`/`freeVolume`）、`fuel`（`stlRemaining`/`stlCapacity`/`ftlRemaining`/`ftlCapacity`）。
     - `warehouses`：出发地空间站仓库的 `naturalId`、`exchangeCode` 与 `items` 库存。
     - `routes`：`registered`（FLEET 本地记录）、`live`（实时运行态）与 `definitions`（游戏服务端原生定义）。

**若 `routes.refreshError` 非空：** 向用户说明服务端航线刷新失败原因，先不要基于过期缓存执行删除或 `update_cargo`。

## 第 3 阶段：航线与补给规划

根据用户需求调用对应只读规划工具，不要直接创建航线或下单：

### 场景 A：单趟环线规划（`prun_fleet_plan_chain`）

- 传入 `origin`（交易所代码如 `CI1`/`NC1`/`AI1`/`IC1`、空间站或星球名/`naturalId`）与目标站点（`planets` 数组或已存在的 `groupName`，二选一）。
- 单趟规划与建线均会自动按飞船剩余舱容与基地仓储上限二分适配最大补给天数（与 `XIT FLEET` 面板「生成原生 RT」同口径，结果返回 `fittedSupplyDays`）；如需额外限制上限可传 `maxSupplyDays`（缺省读取面板 `chainSupplyDays` 或全自动适配）。
- 优先传入真实 `ship`（默认 `estimateFlightTime: true`，同时估算各段航时与油耗并按到站时间校正补给量）；若做假想船型测算不传 `ship`，则必须同时提供正数 `shipCapacityWeight`（吨）和 `shipCapacityVolume`（立方米）。
- 若用户明确指定停靠顺序，传 `manualBaseOrder: true`；否则由规划器自动排序。
- 向用户汇报以下关键结果：
  - **停靠与装卸**：`plan.stops` 中每站的 `unloadCx`、`unloadChain`、`load`、`clipped`（是否因舱容裁剪），以及 `plan.filteredStops`（被跳过的无操作站点及原因）。
  - **货舱利用率**：对比 `plan.peakLoad`、`plan.loadOnDeparture`、`plan.loadOnReturn` 与 `plan.capacity` / `plan.freeCapacity`；重点标出 `plan.overCapacity`、`plan.hasUnmetChainDemand` 与 `plan.warnings`。
  - **出发地备货缺口**：`readinessGaps.cxBillShortfall`（含全部站点的总装船缺口）与 `readinessGaps.purchaseBillShortfall`（仅开启 `cxBuy` 基地的采购缺口）。
  - **航时与油耗**：`flightEstimate`（每段航时与状态）及 `fuelEstimate`（`stl`/`ftl`）。

### 场景 B：闭环原生 RT 规划（`prun_fleet_plan_loop`）

- 传入必填项 `ship`、`origin`，以及 `planets` 或 `groupName` 二选一；按需传 `manualBaseOrder`。
- 按以下顺序解读返回值并汇报给用户：
  1. **收敛与阻塞判断**：检查 `ok` 与 `converged`。
     - **若 `ok === false`：** 完整展示 `blockedReason` 与 `reasons`（常见原因：按收敛天数配货超出剩余舱容、飞行估时不完整、配货天数未收敛、某站点某物料每轮缺口、缺少物料重量体积或生产消耗数据），并提出可行方案（换更大货舱飞船、减少单组基地数、改用单趟 `prun_fleet_plan_chain`）。不得继续创建循环航线。
  2. **周期与每轮油耗**：`supplyDays`（收敛配货天数）、`cycleHours`（单轮总飞行小时）、`fuelPerRound`（`{ stl, ftl }`）及 `legs` 各段航时与飞行档位。
  3. **首轮 vs 稳态账单**：
     - `firstRoundPlan`：`bill`（首轮需在出发地备齐的总量，已含 `firstRefill` 首轮补油）、`loopOriginReturn`（回运周转产物）、`sustainRounds`（出发地现有库存可维持轮数）。
     - `steadyPlan`：`recurringBill`（后续每轮净补货量）、`fullLoadUsableDays`（满载可用天数参考）。
  4. **出发地即时缺口**：展示 `shortfall`（`originBill` 减去 `originStock` 后的净缺口）；若 `shortfall` 非空，提示用户可在第 4 阶段用 `prun_fleet_purchase` 备货。

### 场景 C：出发地采购缺口测算（`prun_fleet_purchase`）

- 始终先以 `mode: "plan"` 调用（默认 `maxPremiumPercent: 20`，可按用户要求调整溢价阈值）：
  - 基于已有航线：传 `routeId` 或 `naturalId`，按需传 `rounds`（正整数，默认 `1`；循环航线若运行中按 `recurringBill * rounds` 计算，未运行按首轮 `loopStockingBill` 计算）。
  - 基于手动清单：传 `origin`（或 `exchangeCode`）与 `bill`（`{ "RAT": 500, "DW": 500 }`，正数会自动向上取整）。
- 向用户汇报 `origin`、`exchangeCode`、`rounds`、`shortfall`、`manualStock`（需手动备货/回运周转项）、`warnings`（如 `SF`/`FF` 在该交易所无卖单会被排除出 CX Buy 并提示手动备油），以及 `pricing` 估价明细：
  - 列出待购物料的**采购数量、当前单价（`unitPrice`）、预计总价（`totalPrice`）**及总计预估花费（`pricing.totalEstimatedCost` + `pricing.currency`）；若存在 `insufficientOrderBook === true` 或 `priceSource === "missing"` 一并提示。
  - 若 `pricing.requiresPriceConfirmation === true`（`pricing.highPriceItems` 非空），显式标出每项高价物料的**参考均价（`referenceAverage`）与溢价幅度（`premiumPercent`）**，待第 4 阶段由用户决定继续购买或修改 RT。

## 第 4 阶段：写操作与执行（必须用户确认）

**强门禁：** 执行任何写工具前，先输出清晰的结构化变更摘要（工具名、目标对象、具体参数、循环/分配开关、采购明细或删除影响），再用 `AskUserQuestion` 请求确认：

```text
AskUserQuestion: 确认执行上述 FLEET 写操作？
- **确认执行** — 调用写工具落地变更
- **先调整参数** — 修改方案后重新规划
- **取消** — 仅保留当前规划结果，不做任何修改
```

**若写操作前已知 `allowWrite === false`，或调用返回 `WRITE_DISABLED`：** 停止写调用，向用户提示权限未开并给出手动步骤：

> 1. 在游戏内打开 `XIT SET -> MCP`
> 2. 确认了解高危权限与 ToS 风险后，手动勾选 **允许 FLEET 写操作**
> 3. 完成后回复「已开启」，我将继续执行本次已确认的操作（操作结束后可随时关闭该开关）

等待用户回复后，调用 `prun_status` 确认 `allowWrite === true` 再执行。

### 标准执行顺序：建线 -> 查库存 -> 补给（含高价风控）-> 分配船只

新规划或调整原生 RT 航线时，必须严格按以下闭环推进，确保出发地备齐库存后再让船只出发：

1. **先建线，不直接分配船只**：推荐先调用 `prun_fleet_create_route(..., assignShip: false)` 写入航线定义（即使传入 `assignShip: true`，出发地库存不足时工具也会自动拦截分配并返回 `assignBlocked`，航线保留但 `assignedShip: null`）。严禁私自传 `forceAssign: true` 绕过检查。
2. **核查出发地库存与价格风险**：调用 `prun_fleet_purchase({ routeId, mode: "plan", maxPremiumPercent: 20 })` 检查 `shortfall` 与 `pricing`，按结果严格分支：
   - **分支 1：`shortfall` 为空（库存充足）**
     - 向用户确认后，直接调用 `prun_fleet_manage_route({ routeId, action: "assign_ship", ship })` 分配船只。
   - **分支 2：`shortfall` 非空且 `pricing.requiresPriceConfirmation === false`（价格正常）**
     - 向用户展示采购清单（含每项物料的采购数量、当前单价、预计总价及总计预估花费），经 `AskUserQuestion` 确认后优先用 `mode: "preview"`（或用户明确授权 `mode: "execute"`）完成采购。
     - 采购完成后再次核对出发地库存（确认 `shortfall` 为空），再调用 `prun_fleet_manage_route({ routeId, action: "assign_ship", ship })` 分配船只。
   - **分支 3：`shortfall` 非空且 `pricing.requiresPriceConfirmation === true`（或 `mode: "execute"` 返回 `PRICE_TOO_HIGH`）**
     - 立即暂停采购与分配，用清晰表格向用户汇报所有高价物料明细（并在表格下方写明本次补给总计预估花费 `pricing.totalEstimatedCost` 与币种 `pricing.currency`；若存在卖单深度不足 `insufficientOrderBook === true` 也需注明）：

       | 物料 | 采购数量 | 当前单价 | 预计总价（含币种） | 参考均价 | 溢价幅度 |
       | --- | --- | --- | --- | --- | --- |
       | `ticker` | `quantity` | `unitPrice` | `totalPrice` + `currency` | `referenceAverage` | `+premiumPercent%` |

     - 使用 `AskUserQuestion` 给出明确决策选项，**严禁擅自传 `confirmHighPrice: true`**：

       ```text
       AskUserQuestion: 检测到部分补给物料高于参考均价超过阈值，请选择下一步操作：
       - **按当前价格继续购买** — 执行采购（`preview` 或确认后 `execute` + `confirmHighPrice: true`），补齐出发地库存后再分配船只
       - **修改 RT 航线 / 调整补给计划** — 调整目标基地、分组或环线配置，通过 `prun_fleet_manage_route(action: "update_cargo")` 或重新规划以避开高价物料
       - **暂缓购买与分配** — 保留未分配船只的 RT 航线，等待市场价格回落
       ```

### 4.1 创建原生 RT 航线（`prun_fleet_create_route`）

- 确认摘要必须列明：`ship`、`origin`、目标 `planets`/`groupName`、`chainName`、`loop`（开启时会重新跑闭环规划并打开服务端 `repeats`）、`assignShip`（推荐先设为 `false`，走完库存校验与补给后再分配）、预计 `cycleHours` 与 `fuelPerRound`。
- **注意：**
  - 写入前扩展会自动执行 `checkNativeRoute`，若返回 `ROUTE_CHECK_FAILED`，展示 `details.issues` 并停止。
  - 若写入中途出错，扩展会自动回滚已半创建的航线；若 `loop: true` 但服务端 `repeats` 未生效，`warnings` 会提示且会自动跳过 `assignShip`。
  - 若传入 `assignShip: true` 且出发地库存不足，扩展会先创建航线但自动拦截分配，返回 `assignedShip: null` 与 `assignBlocked`（错误码 `INSUFFICIENT_ORIGIN_STOCK` 及 `shortfall` 详情）；此时必须先走补给流程，不得私自传 `forceAssign: true`。
  - 分配飞船要求该船当前不在飞且未绑定其他航线（否则报 `SHIP_IN_FLIGHT` 或 `SHIP_ALREADY_ASSIGNED`）。

### 4.2 管理既有原生 RT 航线（`prun_fleet_manage_route`）

先通过 `prun_fleet_get_state({ refreshRoutes: true })` 确认真实 `routeId` / `naturalId`，按 `action` 传参：

- `action: "rename"`：必填 `routeId`、`name`。
- `action: "set_repeats"`：必填 `routeId`、`repeats`（布尔值）。
- `action: "assign_ship"`：必填 `routeId`；推荐显式传 `ship`（本地记录已有 `shipId` 时可省略）。分配前扩展会校验出发地仓库库存，若 `shortfall` 非空会拒绝分配并报 `INSUFFICIENT_ORIGIN_STOCK`（除非飞船已绑定该航线 `alreadyAssigned: true`）；严禁未经用户明确要求私自传 `forceAssign: true`，遇缺货应先走 4.3 补给采购。飞船在飞或已分配其他航线也会失败。
- `action: "delete"`：**不可逆破坏性操作**，必填 `routeId`；同时删除服务端原生航线与 FLEET 本地记录，确认提示中必须显式标出被删航线名、`naturalId` 及关联飞船。
- `action: "update_cargo"`：必填 `routeId`，仅允许对**未分配船只**的航线执行（已分配会报 `ROUTE_ASSIGNED`）。可选覆盖 `ship`、`origin`、`planets`、`groupName`、`exchangeCode`、`manualBaseOrder`、`loop`（省略时从本地/服务端记录推断）。当用户因高价补给选择「修改 RT 航线」时，可先调整基地/补给配置再执行此动作或重新规划。
  - **若返回 `CARGO_UPDATE_INCOMPATIBLE`：** 告知用户当前规划的航点、步骤结构或燃料档位与原航线不一致，无法原地更新配货，建议用户改用「新建航线 + 删除旧航线」。

### 4.3 出发地补给采购（`prun_fleet_purchase`）

遵循 **plan -> 价格风控确认 -> preview -> execute** 安全梯度：

1. **已完成 `mode: "plan"` 且 `shortfall` 为空（或 `packageData === null`）：** 告知用户出发地库存已满足或无有效交易所采购项，无需预览或执行；若为航线备货流程，可直接进入分配船只确认。
2. **高价风控门禁（`pricing.requiresPriceConfirmation === true`）：** 无论准备调用 `preview` 还是 `execute`，只要 `pricing.highPriceItems` 非空，必须先按上方表格格式向用户汇报每项高价物料的**代码、采购数量、当前单价、预计总价（含币种）、参考均价、溢价幅度**与总计预估花费，并用 `AskUserQuestion` 等待用户选择「按当前价格继续购买」、「修改 RT 航线」或「暂缓购买与分配」。
3. **默认推荐 `mode: "preview"`（无需 `allowWrite`）：** 将采购包暂存到 `stagedDispatch` 并打开游戏窗口 `XIT FLEETACT`（存在高价物料时会在 `warnings` 中提示高价代码，需用户人工确认下单），告知用户：

> 1. 在游戏内查看自动打开的 `XIT FLEETACT` 窗口
> 2. 核对物料清单、数量、单价与目标交易所总价
> 3. 确认无误后在游戏内手动点击执行采购

4. **仅在用户明确要求自动执行时使用 `mode: "execute"`（需 `allowWrite === true`）：**
   - 确认摘要必须逐项列出 `packageData` 与 `pricing.items` 里的物料代码、采购数量、当前单价、预计总价（含币种）、交易所与 `warnings`，经 `AskUserQuestion` 确认后再调用（将入队 `mcp-fleet-purchase` 并打开 `XIT FLEETACT`）。
   - 若存在高价物料且未传 `confirmHighPrice: true`，工具会硬拦截并返回 `PRICE_TOO_HIGH`。**严禁擅自传 `confirmHighPrice: true`**，仅在用户已审阅高价明细并明确选择「按当前价格继续购买」后方可传入 `confirmHighPrice: true`。

### 4.4 更新 FLEET 调度配置（`prun_fleet_update_config`）

按 `action` 构造精确参数，写前展示修改前后的对比摘要：

- `set_base_group`：必填 `name`（分组名）、`planets`（完整基地列表，会覆盖该分组在所有基地上的归属关系）。
- `delete_base_group`：必填 `name`（从所有基地移除该分组标签）。
- `set_base_config`：必填 `planet`（星球名/`naturalId`/`siteId`/别名）、`config` 对象，支持字段：
  - `products?: string[]`（基地产物代码列表，无效代码会返回在 `ignoredTickers`）
  - `alias?: string | null`（别名，`null` 清空）
  - `groups?: string[]`（所属分组列表）
  - `resupplyDays?: number | null`（别名 `days`，非负数字或 `null` 恢复默认）
  - `resupply?: boolean`、`repair?: boolean`、`repAdvance?: "now" | "24" | "48"`、`consumablesOnly?: boolean`、`includeConsumables?: boolean`、`cxBuy?: boolean`、`ship?: string | null`
- `set_ship_config`：必填 `ship`（注册号/船名/`shipId`）、`config` 对象，支持字段：
  - `sf` / `stlTarget?: number`、`ff` / `ftlTarget?: number`（非负整数；两者均为 `0` 时清除目标）
  - `clearFuelTarget?: boolean`（设为 `true` 直接清除该船油量目标）
  - `selectedInChain?: boolean`（是否纳入环线选船列表）
  - `assignedPlanets?: string[]`（分配给该船的基地列表，同步更新 FLEET 面板 `baseConfigs`）
- `set_settings`：必填 `config` 对象，支持字段：
  - `resupply` / `defaultResupplyDays?: number`、`red` / `burnRedDays?: number`、`yellow` / `burnYellowDays?: number`
  - `nxEnabled?: boolean`
  - `chainLoopMode?: boolean`、`chainAllowPartialCargo?: boolean`、`chainSupplyDays?: number | null`、`chainGroup?: string | null`

## 第 5 阶段：写后校验

每次写操作返回后，必须执行一次只读复核再向用户汇报终态：

- **创建 / 管理原生 RT 航线后：** 调用 `prun_fleet_get_state({ refreshRoutes: true, routeId, ship })`，核对 `routes.definitions`、`routes.registered`、循环开关 `repeats`、飞船 `assignedRoute` 与 `warnings`；若删除航线，确认该 `routeId` 已从 `definitions` 与 `registered` 中消失。
- **更新 FLEET 配置后：** 调用 `prun_fleet_get_state()` 或 `prun_get_bases({ planet })` 核对 `config` / 基地属性已按预期更新，并向用户提示是否存在 `ignoredTickers`。
- **执行采购后：**
  - `mode: "preview"`：确认返回 `staged: true`、`buffer: "XIT FLEETACT"`，提醒用户在游戏窗口内手动点击执行；待用户确认买完后，再调用 `prun_fleet_purchase({ routeId, mode: "plan" })` 或 `prun_fleet_get_state()` 复核 `shortfall` 已清空，再执行 `assign_ship`。
  - `mode: "execute"`：等待采购队列在游戏内完成后，调用 `prun_fleet_get_state()` 与 `prun_fleet_purchase({ routeId, mode: "plan" })` 核对目标 `warehouses` 库存增量与剩余缺口；确认出发地库存充足后再向用户确认并分配船只。

## 9 工具精确参数速查表

| 工具名 | 写权限 | 必填参数 | 可选参数（含默认值） |
| --- | --- | --- | --- |
| `prun_status` | 否 | 无 | 无（未连接时亦可调用，返回诊断 `hint`） |
| `prun_get_bases` | 否 | 无 | `siteId`, `planet`, `includeProduction` (`true`), `includeWorkforce` (`true`), `includeBurn` (`true`), `includeStorage` (`true`) |
| `prun_fleet_get_state` | 仅 `refreshRoutes: true` 需要 | 无 | `refreshRoutes` (`false`), `ship`, `routeId` |
| `prun_fleet_plan_chain` | 否 | `origin`，以及 `planets` 或 `groupName`（未传 `ship` 时还必填 `shipCapacityWeight` 与 `shipCapacityVolume`） | `planets`, `groupName`, `ship`, `shipCapacityWeight`, `shipCapacityVolume`, `exchangeCode`, `manualBaseOrder` (`false`), `estimateFlightTime` (`true`), `maxSupplyDays` |
| `prun_fleet_plan_loop` | 否 | `ship`, `origin`，以及 `planets` 或 `groupName` | `planets`, `groupName`, `manualBaseOrder` (`false`) |
| `prun_fleet_create_route` | 是 | `ship`, `origin`，以及 `planets` 或 `groupName` | `planets`, `groupName`, `chainName`, `exchangeCode`, `manualBaseOrder` (`false`), `loop` (`false`), `assignShip` (`false`), `forceAssign` (`false`), `maxSupplyDays`, `allowPartialCargo` |
| `prun_fleet_manage_route` | 是 | `routeId`, `action` (`rename` \| `set_repeats` \| `assign_ship` \| `delete` \| `update_cargo`)，及对应 action 必填项 | `name`, `repeats`, `ship`, `forceAssign` (`false`), `origin`, `planets`, `groupName`, `exchangeCode`, `manualBaseOrder` (`false`), `loop`, `maxSupplyDays`, `allowPartialCargo` |
| `prun_fleet_purchase` | 仅 `execute` 需要 | `routeId` / `naturalId` 或 `bill`（手动 `bill` 时还需 `origin` 或 `exchangeCode`） | `mode` (`"plan"` \| `"preview"` \| `"execute"`，默认 `"plan"`), `routeId`, `naturalId`, `rounds` (`1`), `origin`, `bill`, `exchangeCode`, `maxPremiumPercent` (`20`), `confirmHighPrice` (`false`) |
| `prun_fleet_update_config` | 是 | `action` (`set_base_group` \| `delete_base_group` \| `set_base_config` \| `set_ship_config` \| `set_settings`)，及对应 action 必填项 | `name`, `planets`, `planet`, `ship`, `config` |

## 常见故障排查

### 1. 未连接（`NOT_CONNECTED` 或 `connected: false`）

1. 检查 `prun_status` 返回的 `port` 与 `tokenConfigured`。
2. 确认已构建并启动 `mcp/dist/index.js`（位于仓库 `mcp/` 目录，Node.js >= 22.16.0）。
3. 确认浏览器已打开 `https://apex.prosperousuniverse.com`（仅允许此 Origin，其他来源会被拒返 HTTP `403`）且 `XIT SET -> MCP` 中已开启桥接、端口一致。

### 2. 鉴权失败（WebSocket 关闭码 `4001` / `auth_failed`）

1. 在游戏内打开 `XIT SET -> MCP` 核对当前 Token（重新生成 Token 会导致旧客户端失效）。
2. 将最新 Token 更新到 MCP 客户端配置中的 `RPRUN_MCP_TOKEN`（去掉首尾空格）。
3. 重启 MCP 客户端/Server，然后在 `XIT SET -> MCP` 点击 **重连**，再调用 `prun_status` 验证。

### 3. 写权限未开启（`WRITE_DISABLED`）

1. 确认本次操作确实需要写权限；若只是采购，优先降级为 `prun_fleet_purchase(mode: "preview")` 让用户在 `XIT FLEETACT` 手动点击执行。
2. 若确需自动写入，按第 4 阶段指引请用户在 `XIT SET -> MCP` 手动勾选 **允许 FLEET 写操作** 后重试。

### 4. 数据未就绪、并发占用或超时（`stores.*.fetched === false` / `ROUTE_BUSY` / `TIMEOUT`）

1. **Store 未就绪**：在 `prun_status.stores` 中定位 `fetched: false` 的项，提示用户在游戏内打开对应面板（`BS`、`SHP`、`INV`、`FLT`）加载数据后重试。
2. **`ROUTE_BUSY`**：原生 RT 同一时间仅处理一个写/更新请求；等待前一个请求结束后重试，切勿并发调用 `prun_fleet_create_route` 与 `update_cargo`。
3. **`TIMEOUT`（默认 30 秒）**：检查游戏标签页是否被浏览器后台休眠节流，请用户切回游戏标签页激活连接后重试。

### 5. 规划失败或蓝图 / 网关 / 舱容数据缺失（`PLAN_UNAVAILABLE` / `LOOP_PLAN_FAILED` / `INVALID_STATE` / `ROUTE_CHECK_FAILED` / `CARGO_UPDATE_INCOMPATIBLE`）

1. **`PLAN_UNAVAILABLE` / `INVALID_STATE`**：检查 `prun_get_bases` 的 `burn.loaded` 与 `prun_fleet_get_state` 中飞船 `cargo.weightCapacity`/`volumeCapacity`；若数据缺失，请用户在游戏内打开 `BS` / `PROD` / `SHP` 面板刷新后重试。
2. **`LOOP_PLAN_FAILED`**：读取返回的 `reasons`（或 `prun_fleet_plan_loop` 的 `blockedReason`），若提示飞行估时不完整，通常是缺少飞船蓝图、星系/轨道或网关数据，请用户在游戏内打开 `SHP`（飞船详情）与 `FLT` / `XIT FLEET` 触发相关数据加载；若提示超舱容或未收敛，建议换大船或拆分基地组。
3. **`ROUTE_CHECK_FAILED` / `CARGO_UPDATE_INCOMPATIBLE`**：展示 `details.issues` 给用户；原地更新配货不兼容时，不要强行覆盖，改走「规划 -> 新建航线 -> 验证 -> 删除旧航线」流程。

### 6. 出发地库存不足被拦截（`INSUFFICIENT_ORIGIN_STOCK` / `assignBlocked`）

1. **触发原因**：执行 `prun_fleet_manage_route(action: "assign_ship")` 时出发地仓库库存不足以覆盖首轮/单趟装船与补油需求（直接报 `INSUFFICIENT_ORIGIN_STOCK`），或在 `prun_fleet_create_route(..., assignShip: true)` 时建线成功但自动跳过分配并在返回值附带 `assignBlocked`（`assignedShip: null`）。
2. **诊断要点**：读取错误详情或 `assignBlocked` 中的 `origin`、`requiredBill`、`originStock`、`shortfall`，向用户明确列出缺少哪些物料及缺口数量。
3. **处理路径**：
   - 严禁私自传 `forceAssign: true` 绕过库存拦截（仅当用户明确主动要求强行分配时才可使用）。
   - 对该 `routeId` 调用 `prun_fleet_purchase({ routeId, mode: "plan", maxPremiumPercent: 20 })` 进入标准补给流程（含高价风控汇报与用户确认）。
   - 采购到账并复核 `shortfall` 为空后，再调用 `prun_fleet_manage_route({ routeId, action: "assign_ship", ship })` 分配船只。

### 7. 补给物料价格高于均价过多被拦截（`PRICE_TOO_HIGH` / `pricing.requiresPriceConfirmation === true`）

1. **触发原因**：`prun_fleet_purchase` 计算订单簿（`cxob`）或 FIO `Ask` 成交单价后，发现至少一项物料相对参考均价（`PriceAverage` / `VWAP7D`）的溢价比例 `premiumPercent` 超过 `maxPremiumPercent`（默认 `20`）；在 `mode: "execute"` 且未传 `confirmHighPrice: true` 时硬拦截并返回 `PRICE_TOO_HIGH`。
2. **诊断要点**：从错误详情或 `pricing` 中读取 `currency`、`highPriceThresholdPercent`、`totalEstimatedCost` 以及 `highPriceItems`（含每项的 `ticker`、`quantity`、`unitPrice`、`totalPrice`、`referenceAverage`、`premiumPercent`、`priceSource`、`insufficientOrderBook`）。
3. **处理路径**：
   - 严禁擅自传 `confirmHighPrice: true` 直接重试。
   - 用表格向用户完整汇报每项高价物料的**代码、采购数量、当前单价、预计总价（含币种）、参考均价、溢价幅度**以及本次总计预估花费，再通过 `AskUserQuestion` 交由用户决策：
     - **继续购买**：经用户明确确认接受该价格后，再走 `mode: "preview"` 或携带 `confirmHighPrice: true` 调用 `mode: "execute"`；
     - **修改 RT 航线**：调整基地配置、更换补给方案或目标基地，并用 `prun_fleet_manage_route(action: "update_cargo")` 或重新规划以避开高价物料；
     - **暂缓操作**：保留未分配船只的 RT 航线，待交易所卖单回落后再采购并分配。
