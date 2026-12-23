<script lang="ts">
import { shallowRef } from 'vue';

// ── 跨实例的「换汇进行中」锁 ─────────────────────────────────────────
// Tabs 不保留非活动页签的实例：切到「交易所换汇」会销毁本组件，但 handleSwap
// 的异步流程仍在跑（通过 socket 依次创建两笔草案并打开各自的 CONTD 窗口）。
// 切回来时是新实例、phase 回到 idle，玩家若再次点击提交会重复建单。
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
  listeners: Set<(phase: SwapPhase, err: string | null, warn: string | null) => void>;
};

/** 正在进行的换汇流程；null 表示空闲。实例销毁不释放，只由流程自己结束清除。 */
export const activeSwap = shallowRef<SwapOwner | null>(null);

/** 广播到指定 owner 的关注者。
 *  收尾时锁可能已经清空，所以广播必须针对 owner 自己的集合，不能读 activeSwap。 */
export function notifyOwner(
  owner: SwapOwner,
  phase: SwapPhase,
  err: string | null,
  warn: string | null = null,
) {
  for (const listener of owner.listeners) {
    listener(phase, err, warn);
  }
}
</script>

<script setup lang="ts">
// 换汇页：选定 (源货币 -> 目标货币) 与金额，按钮触发两笔 RAT 合同的顺序创建：
//   1. BUY  RAT @ HRT, currency = 源货币   （玩家付源币买 RAT → 源币出账）
//   2. SELL RAT @ HRT, currency = 目标货币（玩家卖 RAT 得目标币 → 目标币进账）
// 复用 CONTGEN/new-and-fill 的 newContractDraftAndFill：通过 WebSocket 直接
// 创建、写入模板并保存条件，然后分别打开两笔草案各自的 CONTD <naturalId> 窗口。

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
const warning = ref<string | null>(null);
const isWorking = computed(() => phase.value === 'first' || phase.value === 'second');

const setPhase = (next: SwapPhase, err: string | null = null, warn: string | null = null) => {
  phase.value = next;
  error.value = err;
  warning.value = warn;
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
  owner.listeners.add((next, err, warn) => {
    if (!disposed) {
      setPhase(next, err, warn);
    }
  });
  activeSwap.value = owner;
  setPhase('first');
  error.value = null;
  warning.value = null;
  try {
    await runSwap(owner);
  } catch (e) {
    // 兜底：任何位置抛出都必须释放锁，
    // 否则锁永远留在模块作用域里，之后所有提交都会被拒绝，直到刷新页面。
    releaseSwap(owner, `换汇失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 真正的两笔流程：依次通过 socket 创建并保存两笔草案，各自打开对应的 CONTD 窗口。 */
async function runSwap(owner: SwapOwner) {
  const buyJson = buildSwapJson('BUY', fromCurrency.value);
  const sellJson = buildSwapJson('SELL', toCurrency.value);
  const unopened: string[] = [];

  owner.phase = 'first';
  notifyOwner(owner, 'first', null);
  let buyResult: Awaited<ReturnType<typeof newContractDraftAndFill>>;
  try {
    buyResult = await newContractDraftAndFill(buyJson);
  } catch (e) {
    throw new Error(`第一笔合同创建失败：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!buyResult.bufferOpened) {
    unopened.push(`CONTD ${buyResult.newNaturalId}`);
  }

  owner.phase = 'second';
  notifyOwner(owner, 'second', null);
  let sellResult: Awaited<ReturnType<typeof newContractDraftAndFill>>;
  try {
    sellResult = await newContractDraftAndFill(sellJson);
  } catch (e) {
    const buyWindowNote = buyResult.bufferOpened
      ? ''
      : `，且第一笔窗口未确认打开，请手动打开 CONTD ${buyResult.newNaturalId}`;
    throw new Error(
      `第二笔合同创建失败（第一笔草案 ${buyResult.newNaturalId} 已保存${buyWindowNote}，请勿重复提交换汇）：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!sellResult.bufferOpened) {
    unopened.push(`CONTD ${sellResult.newNaturalId}`);
  }

  // 两笔均已保存到服务端：若窗口未确认打开，走橙色警告而非红色报错，以便玩家区分已落库与创建失败。
  const openWarning =
    unopened.length > 0
      ? `两笔草案已保存，但以下窗口未确认打开，请手动打开：${unopened.join('、')}`
      : null;
  notifyOwner(owner, 'done', null, openWarning);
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
let swapListener: ((phase: SwapPhase, err: string | null, warn: string | null) => void) | undefined;

onMounted(() => {
  disposed = false;
  // 从别的页签切回来、或另外开了一个合同换汇窗口：把本实例加入关注集合，
  // 恢复「进行中」按钮态并继续禁止提交。用集合而不是覆盖回调，先挂载的实例
  // 不会被后来的顶掉。
  const owner = activeSwap.value;
  if (owner !== null) {
    swapListener = (next: SwapPhase, err: string | null, warn: string | null) => {
      if (!disposed) {
        setPhase(next, err, warn);
      }
    };
    owner.listeners.add(swapListener);
    setPhase(owner.phase, null, null);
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
      <div v-else-if="warning" :class="$style.warning">
        <div>⚠ {{ warning }}</div>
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

.warning {
  padding: 6px 8px;
  background: rgba(240, 173, 78, 0.12);
  border: 1px solid rgba(240, 173, 78, 0.45);
  border-radius: 2px;
  font-size: 11px;
  color: var(--rp-cc-status-warning-text, var(--rp-color-orange, #f0ad4e));
}
</style>
