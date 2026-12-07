<script lang="ts">
import { shallowRef } from 'vue';

// ── 跨实例的「换汇进行中」锁 ─────────────────────────────────────────
// Tabs 不保留非活动页签的实例：切到「交易所换汇」会销毁本组件，但 handleSwap
// 的异步流程仍在跑（它会关掉所有 CONTD 窗口、写同一个 contgen-output key、创建
// 合同）。切回来时是新实例、phase 回到 idle，玩家能再点一次提交——两套流程就会
// 互相踩：一方关掉另一方的 CONTD 面板、合同数据互相覆盖、重复建单。
//
// 关键：这段必须放在普通 <script> 里。<script setup> 的顶层声明会被编译进
// **每个组件实例**的作用域（setup 函数体内），两个实例各有各的 let，锁形同虚设；
// 只有普通 <script> 的顶层才是真正的模块作用域，跨实例共享。
//
// 另一点：锁必须是响应式的。`canSubmit` 的第一条就是「锁被占则 false」，
// 若锁是普通对象，computed 在这里短路返回、不收集任何依赖，Vue 3.5 下会把这个
// 无依赖的 computed 永久缓存成 false——锁释放后按钮再也不亮。用 shallowRef
// 存 owner，读写都走 .value，`canSubmit` 才能跟着锁的释放重新计算。
export type SwapPhase = 'idle' | 'first' | 'second' | 'done';

export type SwapOwner = {
  phase: Exclude<SwapPhase, 'idle'>;
  /**
   * 进度回调集合。同一份锁可能同时被多个活着的实例关注（例如玩家另外开了一个
   * 合同换汇窗口，它挂载时也要显示「进行中」）。用集合而不是单个回调，避免后
   * 挂载的实例把先前的回调顶掉，导致先那个实例永远停在 first/second。
   */
  listeners: Set<(phase: SwapPhase, err: string | null) => void>;
};

/** 正在进行的换汇流程；null 表示空闲。实例销毁不释放，只由流程自己结束清除。 */
export const activeSwap = shallowRef<SwapOwner | null>(null);

/** 广播到指定 owner 的关注者。
 *  收尾时锁可能已经清空，所以广播必须针对 owner 自己的集合，不能读 activeSwap。 */
export function notifyOwner(owner: SwapOwner, phase: SwapPhase, err: string | null) {
  for (const listener of owner.listeners) {
    listener(phase, err);
  }
}
</script>

<script setup lang="ts">
// 换汇页：选定 (源货币 -> 目标货币) 与金额，按钮触发两笔 RAT 合同的顺序创建：
//   1. BUY  RAT @ HRT, currency = 源货币   （玩家付源币买 RAT → 源币出账）
//   2. SELL RAT @ HRT, currency = 目标货币（玩家卖 RAT 得目标币 → 目标币进账）
// 复用 CONTGEN/new-and-fill 的 newContractDraftAndFill：把 JSON 写到
// 'contgen-output' workspace key，让 contd-auto-fill 在新打开的 CONTD 面板里
// 自动填表并保存。这样走的是与 CONTGEN 完全相同的稳定路径。

import { computed, ref, onMounted, onUnmounted } from 'vue';
import Active from '@src/components/forms/Active.vue';
import Commands from '@src/components/forms/Commands.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import PrunButton from '@src/components/PrunButton.vue';
import Header from '@src/components/Header.vue';
import { useTileState } from '@src/store/user-data-tiles';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { newContractDraftAndFill } from '@src/features/XIT/CONTGEN/new-and-fill';
import tiles from '@src/infrastructure/prun-ui/tiles';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { closePrunWindow } from '@src/infrastructure/prun-ui/utils/close-prun-window';
import { closeTileWindow } from '@src/infrastructure/prun-ui/utils/close-prun-window';
import { sleep } from '@src/utils/sleep';

// 关闭所有 CONTD 面板并新开一块干净的 list。
//
// helper 跑完后可能把面板切到 detail 视图。该 tile 在 activeTiles 里
// 是否仍被追踪不确定——但任何情况下，玩家看到的 CONTD 窗口都必须先
// 关闭，不然 showBuffer('CONTD', force: true) 想开新面板时会被 activeTiles
// 视为"复用已存在的"，不会真正新开。
//
// 解决：直接遍历 DOM，把所有 .window 里 header 含 "CONTD" 的都点 x 关
// 掉。DOM 层操作是 user-visible 的最后一层，detail 视图面板一定涵盖。
// 关闭所有 CONTD 面板（含 list 和 detail）并新开一块干净的 list。
//
// 运行时观察（[FX BUY/SELL ...] 诊断日志）显示：force showBuffer 之后
// activeTiles 里仍可能有上一轮留下的 1+ 块幽灵 tile——它们的 frame
// DOM 已 disconnect 但 activeTiles 引用没摘掉；helper 内部
// `tiles.find('CONTD').find(t => !t.docked)` 命中数量不稳定，无法
// 保证走的就是新开的那块。
//
// 修复：完全不走 showBuffer 的 force 路径——改为
//   1. 关闭所有 activeTiles 里的 CONTD list（不靠 activeTiles 命中
//      detail；用 DOM 兜底遍历关 detail 视图窗口）；
//   2. 等 reconcile 清空（多轮 close + sleep 直到 undocked=0）；
//   3. `showBuffer('CONTD', force: true)` 重新打开——force 路径走
//      processWindow 新建，1.5 秒内轮询确认 DOM 挂上。
async function reopenContdListView(): Promise<void> {
  // 关掉上一笔留下的 CONTD 面板——list 视图 activeTiles 命中关，
  // detail 视图 activeTiles 看不到（fullCommand 带参数），靠 DOM
  // 兜底遍历关所有 "CONTD" 开头的 window。
  for (const win of _$$(document, `.${C.Window.window}`)) {
    if (_$(win, C.TileFrame.cmd)?.textContent?.trim().startsWith('CONTD') ?? false) {
      closePrunWindow(win);
    }
  }
  for (let i = 0; i < 5; i++) {
    const targets = tiles.find('CONTD').filter(t => !t.docked);
    if (targets.length === 0) {
      break;
    }
    for (const tile of targets) {
      closeTileWindow(tile);
    }
    await sleep(300);
  }
  // 关 autoClose——showBuffer 默认 autoClose=true 会立刻点 x 关掉刚开的
  // 窗口，导致 helper 找不到 ActionBar 上的"新建"按钮。这是长期 bug 的
  // 根因（玩家之前只能看到第二笔能填，因为某种 race 让第二笔撞上了
  // 一块幸存的 panel）。现在显式关闭 autoClose，让 panel 真正存活。
  await showBuffer('CONTD', { force: true, autoClose: false });
  // 等挂上——helper 内部还有 10 秒 waitForStore 兜底，这里只是稍等。
  for (let i = 0; i < 15; i++) {
    await sleep(100);
    if (tiles.find('CONTD').filter(t => !t.docked).length >= 1) {
      return;
    }
  }
}

// PrUn 4 种货币：ICA / NCC / AIC / CIS。两侧应严格不同（同一币种互换无意义）。
// 注：用可变数组（不是 `as const` 元组）——SelectInput 的 props 类型是
// `options: Option[]`，传 readonly 数组 / 元组会被 TS 拒，详见 .vue 报错。
const CURRENCIES: Currency[] = ['ICA', 'NCC', 'AIC', 'CIS'];
type Currency = 'ICA' | 'NCC' | 'AIC' | 'CIS';

// 固定的换汇中间商品 + 固定的换汇地点；玩家不能改。
const COMMODITY = 'RAT';
const LOCATION = 'HRT';

// 表单状态。源默认 ICA、目标默认 AIC —— 与 ORG 表单的常见方向一致。
const fromCurrency = useTileState<Currency>('fromCurrency', 'ICA');
const toCurrency = useTileState<Currency>('toCurrency', 'AIC');
const amount = useTileState<number | undefined>('amount', undefined);

// 命令参数：`FX <源货币> [目标货币]`。右下角点某个货币余额就是这么打开的
// （`FX NCC` 让面板一出来就停在"源 = NCC"）。没有参数时沿用上次的表单。
// 四种货币的命令串各不相同 → 各开各的窗口，互不覆盖。
const parameters = useXitParameters();
const isCurrency = (value: string | undefined): value is Currency =>
  value !== undefined && (CURRENCIES as string[]).includes(value);

const fromParameter = parameters[0]?.toUpperCase();
if (isCurrency(fromParameter)) {
  fromCurrency.value = fromParameter;
  const toParameter = parameters[1]?.toUpperCase();
  if (isCurrency(toParameter) && toParameter !== fromParameter) {
    toCurrency.value = toParameter;
  } else if (toCurrency.value === fromParameter) {
    // 目标和源撞车了（例如从 AIC 入口进来，而上一次的目标就是 AIC）→ 换另一头。
    toCurrency.value = fromParameter === 'ICA' ? 'AIC' : 'ICA';
  }
}

// 玩家在 FX 页填的"金额"语义是"换汇单价"：1 件 RAT 的 BUY/SELL 价格。
// 商品数量固定 1，避免单价×数量算出来的总数让玩家困惑。
// 换汇方向是「源 → 目标」：玩家想把手里的源币换成目标币。
// PrUn BUY/SELL 合同里 currency 表示「合同使用的结算货币」：
//   - BUY RAT  currency=源币   → 玩家付源币 得 RAT（源币出账）；
//   - SELL RAT currency=目标币 → 玩家付 RAT 得目标币（目标币进账）。
// 合同名预设 "BUY{价格}{源币}" / "SELL{价格}{目标币}"。
function buildSwapJson(template: 'BUY' | 'SELL', currency: Currency): string {
  const unitPrice = amount.value ?? 0;
  // 价格取整数：与玩家输入的"1,000,000"格式一致，避免出现小数尾巴。
  const priceText = String(Math.round(unitPrice));
  const name = `${template}${priceText}${currency}`;
  return JSON.stringify(
    {
      template,
      currency,
      location: LOCATION,
      name,
      items: [{ commodity: COMMODITY, amount: 1, price: unitPrice }],
    },
    null,
    2,
  );
}

// 按钮态机：idle → 创建第一笔 → 创建第二笔 → 完成（或中途失败）。
// Phase 与锁的类型定义在普通 <script> 里（真正的模块作用域），见文件顶部。
const phase = ref<SwapPhase>('idle');
const error = ref<string | null>(null);
const isWorking = computed(() => phase.value === 'first' || phase.value === 'second');

const setPhase = (next: SwapPhase, err: string | null = null) => {
  phase.value = next;
  error.value = err;
};

const canSubmit = computed(() => {
  // 有别的实例（或已切走的旧流程）正在换汇时不接受新提交。
  // 注意 activeSwap 是 shallowRef，这里读 .value 会被收集为依赖——锁释放后
  // 这个 computed 才会重新计算；若用普通对象，短路返回会让它被永久缓存成 false。
  if (activeSwap.value !== null || isWorking.value) {
    return false;
  }
  if (fromCurrency.value === toCurrency.value) {
    return false;
  }
  const amt = amount.value;
  return typeof amt === 'number' && Number.isFinite(amt) && amt > 0;
});

const buttonLabel = computed(() => {
  switch (phase.value) {
    case 'first':
      return `创建 BUY ${COMMODITY}…`;
    case 'second':
      return `创建 SELL ${COMMODITY}…`;
    case 'done':
      return '✓ 完成';
    default:
      return '换汇';
  }
});

// 同时禁止：源=目标 / 金额非正 / 工作中。
const validationMessages = computed<string[]>(() => {
  const errs: string[] = [];
  if (fromCurrency.value === toCurrency.value) {
    errs.push('源货币与目标货币必须不同');
  }
  const amt = amount.value;
  if (typeof amt !== 'number' || !Number.isFinite(amt) || amt <= 0) {
    errs.push('金额必须为正数');
  }
  return errs;
});

async function handleSwap() {
  if (!canSubmit.value) {
    return;
  }
  // 抢占跨实例锁：抢到之前再检查一次，避免两次点击同时通过 canSubmit。
  if (activeSwap.value !== null) {
    return;
  }
  const owner: SwapOwner = { phase: 'first', listeners: new Set() };
  // 本实例可能已被销毁（切了页签），写它的 ref 无意义，但要确认它还在才写。
  owner.listeners.add((next, err) => {
    if (!disposed) {
      setPhase(next, err);
    }
  });
  activeSwap.value = owner;
  setPhase('first');
  error.value = null;
  try {
    await runSwap(owner);
  } catch (e) {
    // 兜底：任何位置抛出（含 reopenContdListView 的同步异常）都必须释放锁，
    // 否则锁永远留在模块作用域里，之后所有提交都会被拒绝，直到刷新页面。
    releaseSwap(owner, `换汇失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 等待 CONTD 详情磁贴完成自动填表（Done 或 Error）。 */
async function waitForContdFill(naturalId: string): Promise<void> {
  const command = `CONTD ${naturalId}`;
  let detailTile: PrunTile | undefined;
  const tileDeadline = Date.now() + 10_000;
  while (Date.now() < tileDeadline) {
    detailTile = tiles.find(command).find(t => !t.docked);
    if (detailTile !== undefined) {
      break;
    }
    await sleep(50);
  }
  if (detailTile === undefined) {
    throw new Error(`等待 ${command} 面板超时`);
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let observer: MutationObserver | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const deadline = Date.now() + 30_000;

    const cleanup = () => {
      observer?.disconnect();
      if (timer !== undefined) {
        clearInterval(timer);
      }
    };

    const finish = (err?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (err !== undefined) {
        reject(err);
      } else {
        resolve();
      }
    };

    const check = () => {
      const row = detailTile.anchor.querySelector<HTMLElement>('[data-rprun-auto-fill]');
      if (row !== null) {
        if (row.hasAttribute('data-rprun-status-done')) {
          finish();
          return;
        }
        if (row.hasAttribute('data-rprun-status-error')) {
          const msg = row.textContent?.trim() ?? '';
          finish(new Error(msg !== '' ? msg : 'CONTD 自动填写失败'));
          return;
        }
      }
      if (!detailTile.anchor.isConnected) {
        finish(new Error(`${command} 面板已关闭，自动填写未完成`));
        return;
      }
      if (Date.now() >= deadline) {
        finish(new Error(`等待 ${command} 自动填写超时`));
      }
    };

    observer = new MutationObserver(check);
    observer.observe(detailTile.anchor, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-rprun-status-done', 'data-rprun-status-error'],
    });
    timer = setInterval(check, 100);
    check();
  });
}

/** 真正的两笔流程。任何异常都向上抛给 handleSwap 统一释放锁。 */
async function runSwap(owner: SwapOwner) {
  // 走两轮独立的"重建 list 面板 → 创建填表"流程：
  //   1. 关闭所有 CONTD 面板 → 新开一块 list → 走 helper（BUY RAT currency=源币）
  //   2. 关掉第一笔的 detail 面板 → 再开一块 list → 再走 helper（SELL RAT currency=目标币）
  //
  // 为何这么干——之前反复折戟的两个根因：
  //   (a) helper 内部把 list 切到 detail 后，UI 显示已"填好保存"但 activeTiles
  //       里这块 tile 的 fullCommand 已经带 "CD-XXX" 参数。下一轮 helper 内
  //       部 showBuffer('CONTD') 不带 force 会 focus 它，等不到新建 naturalId
  //       必然超时——所以"第二笔失败：naturalId 超时"。
  //   (b) 上一版尝试保留两块 CONTD 面板（BUY detail 与 list 共存），但 helper
  //       最后一步 dispatch UI_TILES_CHANGE_COMMAND 时会把 list 切走，叠加上
  //       activeTiles 的状态残留，列表里只有一块能跑通——所以"只创建了一笔"。
  //
  // 干净的解决方案：每笔合同前都把当前所有 CONTD 关掉再 force 新开一块 list。
  // 等于每次都是"第一次"——helper 看到全 activeTiles 里只有一块干净的 list，
  // 自然能完整跑完。
  await reopenContdListView();
  owner.phase = 'first';
  notifyOwner(owner, 'first', null);
  try {
    const firstDraft = await newContractDraftAndFill(buildSwapJson('BUY', fromCurrency.value));
    await waitForContdFill(firstDraft.newNaturalId);
  } catch (e) {
    throw new Error(`第一笔合同创建失败：${e instanceof Error ? e.message : String(e)}`);
  }
  await reopenContdListView();
  owner.phase = 'second';
  notifyOwner(owner, 'second', null);
  try {
    const secondDraft = await newContractDraftAndFill(buildSwapJson('SELL', toCurrency.value));
    await waitForContdFill(secondDraft.newNaturalId);
  } catch (e) {
    throw new Error(`第二笔合同创建失败：${e instanceof Error ? e.message : String(e)}`);
  }
  // 两笔都成功：先广播「完成」，再释放锁——释放后按钮才会重新可用。
  notifyOwner(owner, 'done', null);
  if (activeSwap.value === owner) {
    activeSwap.value = null;
  }
  setTimeout(() => {
    if (phase.value === 'done') {
      phase.value = 'idle';
    }
  }, 2000);
}

/** 流程失败/收尾：先广播错误，再释放锁。
 *  顺序不能反：先清锁的话 notifySwap 只能拿到空的 listeners 集合，
 *  所有正在显示进度的实例都收不到错误，phase 卡在 first/second、
 *  isWorking 恒为 true，按钮再也点不了。所以这里直接用 owner 自己的集合广播。 */
function releaseSwap(owner: SwapOwner, err: string | null) {
  notifyOwner(owner, 'idle', err);
  if (activeSwap.value === owner) {
    activeSwap.value = null;
  }
}

// 实例的生命周期标记。切页签会销毁本实例，但进行中的流程仍在跑——
// 它只广播给还挂着的实例，不直接写已销毁实例的 ref。
let disposed = false;
/** 本实例挂在当前锁上的回调；卸载时要摘掉，避免集合里堆已销毁实例的回调。 */
let swapListener: ((phase: SwapPhase, err: string | null) => void) | undefined;

onMounted(() => {
  disposed = false;
  // 从别的页签切回来、或另外开了一个合同换汇窗口：把本实例加入关注集合，
  // 恢复「进行中」按钮态并继续禁止提交。用集合而不是覆盖回调，先挂载的实例
  // 不会被后来的顶掉。
  const owner = activeSwap.value;
  if (owner !== null) {
    swapListener = (next: SwapPhase, err: string | null) => {
      if (!disposed) {
        setPhase(next, err);
      }
    };
    owner.listeners.add(swapListener);
    setPhase(owner.phase, null);
  }
});

onUnmounted(() => {
  disposed = true;
  if (swapListener !== undefined) {
    activeSwap.value?.listeners.delete(swapListener);
    swapListener = undefined;
  }
});
</script>

<template>
  <div :class="$style.root">
    <div :class="$style.titleRow">
      <Header>合同换汇</Header>
      <span :class="$style.hint">商品 {{ COMMODITY }} · 地点 {{ LOCATION }}</span>
    </div>

    <div :class="$style.form">
      <Active label="源货币">
        <SelectInput v-model="fromCurrency" :options="CURRENCIES" />
      </Active>

      <div :class="$style.arrow">➡</div>

      <Active label="目标货币">
        <SelectInput v-model="toCurrency" :options="CURRENCIES" />
      </Active>

      <Active label="换汇单价" :tooltip="`1 件 ${COMMODITY} 的 BUY / SELL 单价。商品数量固定 1。`">
        <NumberInput v-model="amount" :min="1" :class="$style.amountInput" />
      </Active>

      <div v-if="validationMessages.length > 0" :class="$style.errors">
        <div v-for="msg in validationMessages" :key="msg">⚠ {{ msg }}</div>
      </div>
      <div v-else-if="error" :class="$style.errors">
        <div>⚠ {{ error }}</div>
      </div>
    </div>

    <Commands label="操作">
      <PrunButton :disabled="!canSubmit" primary @click="handleSwap">
        {{ buttonLabel }}
      </PrunButton>
    </Commands>
  </div>
</template>

<style module>
.root {
  display: flex;
  flex-direction: column;
  height: 100%;
  padding: 8px 12px 12px;
  box-sizing: border-box;
  gap: 8px;
}

.titleRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.hint {
  font-size: 11px;
  color: rgb(148, 158, 166);
  font-variant-numeric: tabular-nums;
}

.form {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-height: 0;
}

.arrow {
  text-align: center;
  font-size: 18px;
  color: rgb(148, 158, 166);
  margin: -2px 0;
}

.amountInput {
  max-width: 160px;
}

.errors {
  padding: 6px 8px;
  background: rgba(217, 83, 79, 0.15);
  border: 1px solid rgba(217, 83, 79, 0.5);
  border-radius: 2px;
  font-size: 11px;
  color: rgb(229, 115, 115);
}
</style>
