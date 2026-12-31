<script setup lang="ts">
import ActionBar from '@src/components/ActionBar.vue';
import PrunButton from '@src/components/PrunButton.vue';
import Header from '@src/components/Header.vue';
import { ActionRunner } from '@src/features/XIT/ACT/runner/action-runner';
import { useTile } from '@src/hooks/use-tile';
import { Logger, LogTag } from '@src/features/XIT/ACT/runner/logger';
import LogWindow from '@src/features/XIT/ACT/LogWindow.vue';
import ConfigWindow from '@src/features/XIT/ACT/ConfigureWindow.vue';
import { ActionPackageConfig } from '@src/features/XIT/ACT/shared-types';
import { act } from '@src/features/XIT/ACT/act-registry';
import {
  consumeTriggerRun,
  getPackageFinished,
  hasPendingTriggerRun,
} from '@src/features/XIT/ACT/trigger-queue';
import { completeActionPackage } from './action-completion';
import { takeReturnCommand } from '@src/features/XIT/ACT/return-to-source';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';

const { pkg } = defineProps<{ pkg: UserData.ActionPackageData }>();

// 模块级自动标志：ACT 窗口重挂载后组件内 ref 会被重置，
// 提升到模块级让自动标志跨重挂载保持。
const autoAct = ref(false);

const tile = useTile();
let goingToSplit = ref(false);

// 本次执行认领的返回目标。只由用户主动发起的执行（「执行」或「自动」）认领：
// 触发器静默跑同一个包时不去碰队列，否则上一次生成后放弃的登记会被这次运行的结束
// 回调取走，凭空打开别人的飞船界面。
let returnCommand: string | undefined;

const config = ref({
  globalOptions: { skipMissingMaterials: false },
  materialGroups: {},
  actions: {},
} as ActionPackageConfig);

const log = ref([] as { tag: LogTag; message: string }[]);
const logScrolling = ref(true);
const isPreviewing = ref(false);
const isPreparing = ref(false);
const isRunning = ref(false);
const status = ref(undefined as string | undefined);
const actReady = ref(false);
const previewLayout = ref(false);
let runToken = 0;
const logWindow = useTemplateRef<{ fitWindow: () => Promise<void> }>('logWindow');

watch(config, clearLog, { deep: true });

watchEffect(() => {
  for (const name of pkg.groups.map(x => x.name!)) {
    if (config.value.materialGroups[name] === undefined) {
      config.value.materialGroups[name] = {};
    }
  }
  for (const name of pkg.actions.map(x => x.name!)) {
    if (config.value.actions[name] === undefined) {
      config.value.actions[name] = {};
    }
  }
});

const needsConfigure = computed(() => {
  for (const action of pkg.actions) {
    const info = act.getActionInfo(action.type);
    if (info && info.needsConfigure?.(action)) {
      return true;
    }
  }
  for (const group of pkg.groups) {
    const info = act.getMaterialGroupInfo(group.type);
    if (info && info.needsConfigure?.(group)) {
      return true;
    }
  }
  return false;
});

const isValidConfig = computed(() => {
  for (const action of pkg.actions) {
    const info = act.getActionInfo(action.type);
    let actionConfig = config.value.actions[action.name!] ?? {};
    const isValid = info?.isValidConfig?.(action, actionConfig) ?? true;
    if (!isValid) {
      return false;
    }
  }
  for (const group of pkg.groups) {
    const info = act.getMaterialGroupInfo(group.type);
    let groupConfig = config.value.materialGroups[group.name!] ?? {};
    const isValid = info?.isValidConfig?.(group, groupConfig) ?? true;
    if (!isValid) {
      return false;
    }
  }
  return true;
});

const showConfigure = ref(true);

const shouldShowConfigure = computed(() => {
  return needsConfigure.value && (!isValidConfig.value || showConfigure.value);
});

const runner = new ActionRunner({
  tile,
  log: new Logger(logMessage),
  onBufferSplit: () => (goingToSplit.value = true),
  // 所有操作包统一保持单窗口；执行步骤需要展示窗口时由 TileAllocator 另开/复用。
  shouldSplitBuffer: false,
  onStart: () => (isRunning.value = true),
  onEnd: (success: boolean) => {
    isRunning.value = false;
    status.value = undefined;
    autoAct.value = false;
    // 触发器引擎静默打开的 ACT 窗口据此自动关窗（成功/失败/取消均关闭）。
    getPackageFinished(pkg.global.name).value = true;
    // 返回目标只属于认领它的那次执行：失败或取消后立刻丢弃，不让下一次运行捡到。
    const target = returnCommand;
    returnCommand = undefined;
    if (success) {
      completeActionPackage(pkg);
      // 从 SHP 生成维修 ACT 的场景：购物跑完后把来源飞船界面开回来，
      // 省去手动重开去点维修。showBuffer 对已开窗口只做聚焦，不会重复开。
      if (target !== undefined) {
        void showBuffer(target);
      }
    }
  },
  onStatusChanged: (title, keepReady) => {
    status.value = title;
    if (!keepReady) {
      actReady.value = false;
    }
  },
  onActReady: () => {
    actReady.value = true;
  },
  isAutoAct: () => autoAct.value,
});

// 触发器队列监视：队列中出现本操作包的待执行项时自动开始（预览通过后执行）。
// immediate 覆盖触发器新开窗口的场景；窗口已开时由队列变化触发。
watch(
  () => hasPendingTriggerRun(pkg.global.name),
  has => {
    if (has) {
      consumeTriggerRun(pkg.global.name);
      void runAuto(false);
    }
  },
  { immediate: true },
);

function onConfigureApplyClick() {
  showConfigure.value = false;
}

function onConfigureClick() {
  showConfigure.value = true;
}

async function onPreviewClick() {
  if (isRunning.value || isPreviewing.value || isPreparing.value) {
    return;
  }
  const currentToken = ++runToken;
  logScrolling.value = false;
  clearLog();
  isPreviewing.value = true;
  try {
    await runner.preview(pkg, config.value, { forceRefresh: true });
  } finally {
    if (currentToken === runToken) {
      isPreviewing.value = false;
      status.value = undefined;
    }
  }
  if (currentToken !== runToken || log.value.length === 0) {
    return;
  }
  previewLayout.value = true;
  await nextTick();
  await logWindow.value?.fitWindow();
}

// 每次开始执行都先清空上一次遗留的目标：生成步骤失败时 runner.execute 直接返回、
// 不会触发 onEnd，残留值不能留给下一次运行。claim 只给用户主动发起的执行。
function beginExecution(claim: boolean) {
  returnCommand = undefined;
  if (claim) {
    returnCommand = takeReturnCommand(pkg.global.name);
  }
}

async function onExecuteClick() {
  if (isRunning.value || isPreviewing.value || isPreparing.value) {
    return;
  }
  const currentToken = ++runToken;
  logScrolling.value = true;
  clearLog();
  actReady.value = false;
  beginExecution(true);
  isPreparing.value = true;
  let started = false;
  try {
    started = await runner.execute(pkg, config.value);
  } catch (e) {
    runner.log.runtimeError(e);
  } finally {
    if (currentToken === runToken) {
      isPreparing.value = false;
    }
  }
  if (!started && currentToken === runToken) {
    autoAct.value = false;
    status.value = undefined;
    returnCommand = undefined;
  }
}

function onCancelClick() {
  if (isPreparing.value) {
    runToken++;
    isPreparing.value = false;
  }
  actReady.value = false;
  autoAct.value = false;
  runner.cancel();
}

function onActClick() {
  actReady.value = false;
  runner.act();
}

// 运行中切换自动模式：开启后从当前步骤起自动继续；若正停在手动等待处立即唤醒全部等待步骤
function onToggleAutoMidRun() {
  autoAct.value = !autoAct.value;
  if (autoAct.value && isRunning.value) {
    onActClick();
  }
}

// 触发式自动执行：点击后先预览（生成步骤+汇总），预览通过后自动执行。
// 用户点「自动」同样认领来源飞船；触发器静默调用时不认领。
function onAutoClick() {
  void runAuto(true);
}

async function runAuto(claim: boolean) {
  if (isRunning.value || isPreviewing.value || isPreparing.value) {
    return;
  }
  const currentToken = ++runToken;
  autoAct.value = true;
  logScrolling.value = false;
  clearLog();
  returnCommand = undefined;
  isPreviewing.value = true;
  let ok = false;
  try {
    ok = await runner.preview(pkg, config.value, { forceRefresh: claim });
  } catch (e) {
    runner.log.runtimeError(e);
  } finally {
    if (currentToken === runToken) {
      isPreviewing.value = false;
    }
  }
  if (currentToken !== runToken) {
    return;
  }
  if (!ok) {
    autoAct.value = false;
    status.value = undefined;
    // 预览失败不会走到 onEnd：置位完成信号，关闭触发器引擎静默打开的执行窗口。
    getPackageFinished(pkg.global.name).value = true;
    return;
  }
  logScrolling.value = true;
  actReady.value = false;
  beginExecution(claim);
  isPreparing.value = true;
  let started = false;
  try {
    started = await runner.execute(pkg, config.value, { reusePreviewBooks: true });
  } catch (e) {
    runner.log.runtimeError(e);
  } finally {
    if (currentToken === runToken) {
      isPreparing.value = false;
    }
  }
  if (!started && currentToken === runToken) {
    autoAct.value = false;
    status.value = undefined;
    returnCommand = undefined;
    // 执行前步骤生成失败不会走到 onEnd：同样重置自动状态并置位完成信号。
    getPackageFinished(pkg.global.name).value = true;
  }
}

function onSkipClick() {
  actReady.value = false;
  runner.skip();
}

function logMessage(tag: LogTag, message: string) {
  return log.value.push({ tag, message });
}

function clearLog() {
  previewLayout.value = false;
  log.value.length = 0;
}
</script>

<template>
  <div v-if="goingToSplit" />
  <div v-else :class="$style.root">
    <Header :class="$style.header">{{ pkg.global.name }}</Header>
    <ConfigWindow
      v-if="shouldShowConfigure"
      :pkg="pkg"
      :config="config"
      :class="$style.mainWindow" />
    <LogWindow
      v-else
      ref="logWindow"
      :messages="log"
      :scrolling="logScrolling"
      :nowrap="previewLayout"
      :class="$style.mainWindow" />
    <div :class="$style.status">
      <span>状态：</span>
      <span v-if="status">{{ status }}</span>
      <span v-else-if="shouldShowConfigure">请配置材料组参数 ↑</span>
      <span v-else>按执行开始</span>
    </div>
    <ActionBar :class="$style.actionBar">
      <template v-if="shouldShowConfigure">
        <PrunButton primary :disabled="!isValidConfig" @click="onConfigureApplyClick">
          应用
        </PrunButton>
      </template>
      <template v-else-if="isPreviewing || isPreparing">
        <div :class="$style.actionGroup">
          <PrunButton
            v-if="needsConfigure"
            primary
            :disabled="isPreparing"
            @click="onConfigureClick">
            配置
          </PrunButton>
          <PrunButton disabled>预览</PrunButton>
          <PrunButton disabled>执行</PrunButton>
        </div>
      </template>
      <template v-else-if="!isRunning">
        <div :class="$style.actionGroup">
          <PrunButton v-if="needsConfigure" primary @click="onConfigureClick">配置</PrunButton>
          <PrunButton primary @click="onPreviewClick">预览</PrunButton>
          <PrunButton primary :class="$style.executeButton" @click="onExecuteClick">
            执行
          </PrunButton>
          <PrunButton danger :disabled="!isValidConfig" @click="onAutoClick">自动</PrunButton>
          <label :class="$style.skipCheckbox">
            <input
              v-model="config.globalOptions!.skipMissingMaterials"
              type="checkbox" />跳过不足材料
          </label>
        </div>
      </template>
      <template v-else>
        <div :class="$style.actionGroup">
          <PrunButton v-if="needsConfigure" primary disabled>配置</PrunButton>
          <PrunButton primary disabled>预览</PrunButton>
          <PrunButton
            danger
            :disabled="!actReady"
            :class="$style.executeButton"
            @click="onCancelClick">
            取消
          </PrunButton>
          <PrunButton primary :disabled="!actReady" @click="onActClick">执行步骤</PrunButton>
          <PrunButton neutral :disabled="!actReady" @click="onSkipClick">跳过</PrunButton>
          <PrunButton danger @click="onToggleAutoMidRun">
            {{ autoAct ? '🟢 自动' : '自动' }}
          </PrunButton>
          <label :class="$style.skipCheckbox">
            <input
              v-model="config.globalOptions!.skipMissingMaterials"
              type="checkbox" />跳过不足材料
          </label>
        </div>
      </template>
    </ActionBar>
  </div>
</template>

<style module>
.root {
  height: 100%;
  display: flex;
  flex-direction: column;
  user-select: none;
}

.mainWindow {
  flex-grow: 1;
}

.header {
  margin-left: 4px;
}

.status {
  margin-left: 5px;
  margin-top: 5px;
}

.actionBar {
  margin-left: 2px;
  justify-content: flex-start;
  user-select: none;
}

.actionGroup {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.skipCheckbox {
  display: flex;
  align-items: center;
  margin-right: 5px;
  margin-left: 5px;
  font-size: 11px;
  cursor: pointer;
  color: #ccc;
}

.skipCheckbox input {
  margin-right: 4px;
}

/* 使取消和执行按钮宽度相同，保持布局稳定。 */
.executeButton {
  width: 68px;
}
</style>
