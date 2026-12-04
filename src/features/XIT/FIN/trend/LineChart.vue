<script setup lang="ts">
import { Line } from 'vue-chartjs';
import {
  CategoryScale,
  Chart,
  ChartData,
  ChartOptions,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  TimeScale,
  Title,
  Tooltip,
} from 'chart.js';
import zoomPlugin from 'chartjs-plugin-zoom';
import { fixed0, fixed01, hhmm, ddmm, ddmmyyyy, formatCurrency } from '@src/utils/format';
import { chartColors } from '@src/utils/chart-theme';

// 图表颜色统一走主题 token 层；其余主题返回原色板，外观不变。
const colors = computed(() => chartColors());

Chart.register(
  LineController,
  LineElement,
  PointElement,
  LinearScale,
  Title,
  Tooltip,
  CategoryScale,
  TimeScale,
);

const {
  averageFactor = 0.2,
  maintainAspectRatio,
  pan,
  xdata,
  ydata,
  yLabel,
  zoom,
} = defineProps<{
  averageFactor?: number;
  maintainAspectRatio?: boolean;
  pan?: boolean;
  xdata: number[];
  ydata: number[];
  yLabel?: string;
  zoom?: boolean;
}>();

const sortedYData = computed(() => ydata.slice().sort((a, b) => a - b));
const maxY = computed(() => sortedYData.value[sortedYData.value.length - 1]);

function calculateMovingAverage(data: number[], factor: number) {
  factor = Math.min(Math.max(factor, 0), 1);
  const windowSize = Math.max(Math.floor(factor * data.length), 1);
  if (windowSize === 1) {
    return data;
  }

  const halfWindow = Math.floor(windowSize / 2);
  const movingAverage: number[] = [];

  movingAverage.push(data[0]);

  let sum = data[0];
  let start = 0;
  let end = 0;

  for (let i = 1; i < data.length; i++) {
    let chunkStart = i - halfWindow;
    let chunkEnd = i + halfWindow;

    if (chunkStart < 0) {
      chunkEnd += chunkStart;
      chunkStart = 0;
    } else if (chunkEnd >= data.length) {
      chunkStart += chunkEnd - data.length + 1;
      chunkEnd = data.length - 1;
      if (chunkStart === chunkEnd) {
        chunkStart = chunkEnd - 1;
      }
    }

    while (chunkStart > start) {
      sum -= data[start++];
    }

    while (chunkEnd > end) {
      sum += data[++end];
    }

    movingAverage.push(sum / (end - start + 1));
  }

  return movingAverage;
}

// 画布尺寸由容器决定；Chart.js 的比例约束要用同一比例，否则窄屏只多出空白。
const chartWidth = ref(400);
const chartHeight = ref(200);
const aspectRatio = computed(() =>
  chartHeight.value > 0 ? chartWidth.value / chartHeight.value : 2,
);

const chartData = computed<ChartData<'line', number[], number | string | Date>>(() => ({
  labels: xdata,
  datasets: [
    {
      label: yLabel,
      data: ydata,
      borderColor: colors.value.line,
      fill: false,
      pointRadius: 0.25,
      pointBackgroundColor: colors.value.line,
      showLine: false,
    },
    {
      label: undefined,
      data: calculateMovingAverage(ydata, averageFactor),
      borderColor: colors.value.line,
      fill: false,
      pointRadius: 0,
      pointHitRadius: 0,
    },
  ],
}));

const chartOptions = computed<ChartOptions<'line'>>(() => ({
  maintainAspectRatio: maintainAspectRatio,
  aspectRatio: aspectRatio.value,
  scales: {
    x: {
      type: 'time',
      title: {
        display: true,
        text: '日期',
        color: colors.value.label,
        font: {
          family: '"Droid Sans", sans-serif',
        },
      },
      grid: {
        color: colors.value.grid,
      },
      ticks: {
        color: colors.value.tick,
        callback(value: string | number) {
          return ddmm(Number(value));
        },
      },
    },
    y: {
      type: 'linear',
      title: {
        display: true,
        text: yLabel,
        color: colors.value.label,
        font: {
          family: '"Droid Sans", sans-serif',
        },
      },
      grid: {
        color: colors.value.grid,
      },
      ticks: {
        color: colors.value.tick,
        callback(value: string | number) {
          if (typeof value === 'number') {
            if (value >= 1_000_000_000) {
              return formatY(value, 1_000_000_000, 'B');
            }
            if (value >= 1_000_000) {
              return formatY(value, 1_000_000, 'M');
            }
            if (value >= 1_000) {
              return formatY(value, 1_000, 'K');
            }
            return fixed0(value);
          }
          return value;
        },
      },
    },
  },
  plugins: {
    legend: {
      display: false,
    },
    tooltip: {
      mode: 'nearest',
      axis: 'x',
      intersect: false,
      callbacks: {
        title(items): string | void {
          const item = items[0];
          const timestamp = item?.parsed?.x;
          if (timestamp == null) {
            return;
          }
          return `${hhmm(timestamp)} ${ddmmyyyy(timestamp)}`;
        },
        label(item): string | void {
          let label = item.dataset.label || '';

          if (label) {
            label += ': ';
          }
          label += formatCurrency(item.parsed.y);
          return label;
        },
      },
      filter: tooltip => tooltip.datasetIndex === 0,
    },
    zoom: {
      limits: {
        x: { min: xdata[0], max: xdata[xdata.length - 1] },
        y: { min: 0, max: maxY.value * 1.1 },
      },
      pan: {
        enabled: pan,
        mode: 'xy',
        threshold: 5,
      },
      zoom: {
        wheel: {
          enabled: zoom,
        },
        pinch: {
          enabled: zoom,
        },
        mode: 'xy',
      },
    },
  },
  elements: {
    point: {
      radius: 0,
    },
  },
}));

function formatY(value: number, divisor: number, suffix: string) {
  const divided = value / divisor;
  if (divided >= 100) {
    return `${fixed0(divided)}${suffix}`;
  } else {
    return `${fixed01(divided)}${suffix}`;
  }
}

const outerContainer = useTemplateRef<HTMLDivElement>('outer-container');

onMounted(() => {
  const container = outerContainer.value!;
  const measure = () => {
    chartWidth.value = container.clientWidth;
    chartHeight.value = maintainAspectRatio
      ? container.clientWidth / (container.clientWidth < 400 ? 1.4 : 2)
      : container.clientHeight;
  };
  // 先同步量一次，避免首帧按默认比例渲染。
  measure();
  const resizeObserver = new ResizeObserver(measure);
  resizeObserver.observe(container);
});
</script>

<template>
  <div ref="outer-container" :class="$style.outer">
    <div :style="{ position: 'relative', width: `${chartWidth}px`, height: `${chartHeight}px` }">
      <Line :options="chartOptions" :data="chartData" :plugins="[zoomPlugin]" />
    </div>
  </div>
</template>

<style module>
.outer {
  flex-grow: 1;
  overflow: hidden;
}
</style>
