import { useTier } from '@src/features/XIT/FIN/fin-context';

// 资产负债表按容器宽度降列，优先级：名称 > 当前 > 变化 > 上周 > 再上周 > 图表按钮。
// XS 只留名称、当前、变化；S 加上周；M 及以上全部显示。
export function useSheetColumns() {
  const tier = useTier();
  const showLast = computed(() => tier.value !== 'xs');
  const showPrevious = computed(() => tier.value === 'm' || tier.value === 'l');
  const showChart = computed(() => tier.value !== 'xs');
  const count = computed(
    () => 3 + Number(showLast.value) + Number(showPrevious.value) + Number(showChart.value),
  );
  return { showLast, showPrevious, showChart, count };
}
