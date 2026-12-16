<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import Tooltip from '@src/components/Tooltip.vue';
import TextInput from '@src/components/forms/TextInput.vue';
import Active from '@src/components/forms/Active.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import Commands from '@src/components/forms/Commands.vue';
import { showConfirmationOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { initialUserData, userData } from '@src/store/user-data';
import {
  downloadBackup,
  exportUserData,
  flushUserDataSaves,
  importUserData,
  resetUserData,
  restoreBackup,
  saveUserData,
} from '@src/infrastructure/storage/user-data-serializer';
import SelectInput from '@src/components/forms/SelectInput.vue';
import { objectId } from '@src/utils/object-id';
import {
  deleteUserDataBackup,
  getUserDataBackups,
  UserDataBackup,
} from '@src/infrastructure/storage/user-data-backup';
import { ddmmyyyy, hhForXitSet, hhmm } from '@src/utils/format';
import dayjs from 'dayjs';
import { vDraggable } from 'vue-draggable-plus';
import { grip } from '@src/components/grip';
import GripChar from '@src/components/grip/GripChar.vue';
import CloudSyncSection from '@src/features/XIT/SET/CloudSyncSection.vue';

const isDefault24 = computed(() => {
  return hhForXitSet.value(dayjs.duration(12, 'hours').asMilliseconds()) === '13';
});

const timeFormats = computed(() => {
  return [
    {
      label: '24h',
      value: '24H',
    },
    {
      label: '12h',
      value: '12H',
    },
  ] as { label: string; value: UserData.TimeFormat }[];
});

const timeFormat = computed({
  get: () => {
    const format = userData.settings.time;
    if (format === 'DEFAULT') {
      return isDefault24.value ? '24H' : '12H';
    }
    return format;
  },
  set: value => (userData.settings.time = value),
});

// 老数据没有该字段：按 false 处理，开关默认关闭（隐藏 CI2 / NC2）。
const showRareExchanges = computed({
  get: () => userData.settings.showRareExchanges ?? false,
  set: value => (userData.settings.showRareExchanges = value),
});

// INV 右键增强开关。默认关闭（老数据没有该字段时同样按 false 处理）。
const invContextMenu = computed({
  get: () => userData.settings.invContextMenu ?? false,
  set: value => (userData.settings.invContextMenu = value),
});

// 启动在线统计上报开关。默认关闭（老数据没有该字段时同样按 false 处理）。
const reportUserOnStartup = computed({
  get: () => userData.settings.reportUserOnStartup ?? false,
  set: value => (userData.settings.reportUserOnStartup = value),
});

const exchangeChartTypes: { label: string; value: UserData.ExchangeChartType }[] = [
  {
    label: '平滑',
    value: 'SMOOTH',
  },
  {
    label: '对齐',
    value: 'ALIGNED',
  },
  {
    label: '原始',
    value: 'RAW',
  },
];

const currencySettings = computed(() => userData.settings.currency);

const currencyPresets: { label: string; value: UserData.CurrencyPreset }[] = [
  {
    label: '默认',
    value: 'DEFAULT',
  },
  {
    label: '₳',
    value: 'AIC',
  },
  {
    label: '₡',
    value: 'CIS',
  },
  {
    label: 'ǂ',
    value: 'ICA',
  },
  {
    label: '₦',
    value: 'NCC',
  },
  {
    label: '自定义',
    value: 'CUSTOM',
  },
];

const currencyPosition: { label: string; value: UserData.CurrencyPosition }[] = [
  {
    label: '后置',
    value: 'AFTER',
  },
  {
    label: '前置',
    value: 'BEFORE',
  },
];

const currencySpacing: { label: string; value: UserData.CurrencySpacing }[] = [
  {
    label: '有空格',
    value: 'HAS_SPACE',
  },
  {
    label: '无空格',
    value: 'NO_SPACE',
  },
];

const backups = computed(() => getUserDataBackups());

function addSidebarButton() {
  userData.settings.sidebar.push(['SET', 'XIT SET']);
}

function deleteSidebarButton(index: number) {
  userData.settings.sidebar.splice(index, 1);
}

function confirmResetSidebar(ev: Event) {
  showConfirmationOverlay(ev, () => {
    userData.settings.sidebar = structuredClone(initialUserData.settings.sidebar);
  });
}

const SAVE_ERROR_MESSAGE = '保存失败，待保存的更改已保留，已取消自动重载，请重试。';
const saveError = ref('');
const saveErrorSection = ref<'import' | 'backup' | 'reset' | null>(null);
const importWarning = ref('');
const backupWarning = ref('');
const isSaving = ref(false);
const isCloudSyncBusy = ref(false);
const isStorageBusy = computed(() => isSaving.value || isCloudSyncBusy.value);

function reloadPage() {
  window.location.reload();
}

async function saveAndReload(
  section: 'import' | 'backup' | 'reset',
  options?: { skipSecretKeysSave?: boolean; skippedSecretProviders?: string[] },
) {
  isSaving.value = true;
  saveError.value = '';
  saveErrorSection.value = null;
  importWarning.value = '';
  backupWarning.value = '';
  try {
    const saved = await saveUserData(
      section === 'reset'
        ? { allowSecretKeysOverwrite: true, allowOverwriteOnLoadFailure: true }
        : options?.skipSecretKeysSave
          ? { skipSecretKeysSave: true, allowOverwriteOnLoadFailure: true }
          : { allowOverwriteOnLoadFailure: true },
    );
    if (!saved || !(await flushUserDataSaves())) {
      saveError.value = SAVE_ERROR_MESSAGE;
      saveErrorSection.value = section;
      return;
    }
    const skipped = options?.skippedSecretProviders ?? [];
    if (section === 'import' && skipped.length > 0) {
      importWarning.value = `普通设置已导入并保存，以下服务的旧会话 API Key 无法解密未导入（已保留当前已保存的密钥）：${skipped.join('、')}。请点击重载页面生效，或在翻译设置中重新填写。`;
      return;
    }
    if (section === 'backup' && skipped.length > 0) {
      backupWarning.value = `普通设置已从备份恢复并保存，以下服务的旧会话 API Key 无法解密未恢复（已保留当前已保存的密钥）：${skipped.join('、')}。请点击重载页面生效，或在翻译设置中重新填写。`;
      return;
    }
    window.location.reload();
  } finally {
    isSaving.value = false;
  }
}

function importUserDataAndReload() {
  if (isStorageBusy.value) {
    return;
  }
  importUserData(result => {
    if (isStorageBusy.value) {
      return;
    }
    void saveAndReload('import', {
      skipSecretKeysSave:
        result.skippedSecretProviders.length > 0 && !result.hasValidImportedSecrets,
      skippedSecretProviders: result.skippedSecretProviders,
    });
  });
}

async function restoreBackupAndReload(ev: Event, backup: UserDataBackup) {
  if (isStorageBusy.value) {
    return;
  }
  showConfirmationOverlay(
    ev,
    async () => {
      if (isStorageBusy.value) {
        return;
      }
      const result = await restoreBackup(backup);
      if (result === null) {
        return;
      }
      await saveAndReload('backup', {
        skipSecretKeysSave:
          result.skippedSecretProviders.length > 0 && !result.hasValidImportedSecrets,
        skippedSecretProviders: result.skippedSecretProviders,
      });
    },
    {
      message: '确定要恢复此备份吗？这将覆盖你当前的数据。',
    },
  );
}

function confirmDeleteBackup(ev: Event, backup: UserDataBackup) {
  showConfirmationOverlay(ev, () => deleteUserDataBackup(backup));
}

function confirmResetAllData(ev: Event) {
  if (isStorageBusy.value) {
    return;
  }
  showConfirmationOverlay(ev, async () => {
    if (isStorageBusy.value) {
      return;
    }
    resetUserData();
    await saveAndReload('reset');
  });
}

function openDesktopNotifications() {
  showBuffer('XIT DNOT');
}
</script>

<template>
  <SectionHeader>外观</SectionHeader>
  <form>
    <Active label="时间格式">
      <SelectInput v-model="timeFormat" :options="timeFormats" />
    </Active>
    <Active label="默认 CX 图表类型">
      <SelectInput v-model="userData.settings.defaultChartType" :options="exchangeChartTypes" />
    </Active>
  </form>
  <SectionHeader>右键增强</SectionHeader>
  <form>
    <Active
      label="物料右键菜单"
      tooltip="在 INV 里右键物料弹出菜单，可把选中的物料与数量发送到合同草案的内嵌生成器，或发送到 CX 批量售卖面板。支持单个物料、Ctrl 多选与框选。">
      <RadioItem v-model="invContextMenu">启用</RadioItem>
    </Active>
  </form>
  <SectionHeader>交易所</SectionHeader>
  <form>
    <Active
      label="冷门交易所"
      tooltip="在生成操作包、维修单、PLAN / IND 定价等交易所列表里显示 CI2（Arclight）与 NC2（Hubur）。默认隐藏。">
      <RadioItem v-model="showRareExchanges">显示 CI2 / NC2</RadioItem>
    </Active>
  </form>
  <SectionHeader>
    货币符号
    <Tooltip
      :class="$style.tooltip"
      tooltip="显示货币值时使用的货币符号。仅在 Refined PrUn 添加的 UI 中显示。" />
  </SectionHeader>
  <form>
    <Active label="符号">
      <SelectInput v-model="currencySettings.preset" :options="currencyPresets" />
    </Active>
    <Active v-if="currencySettings.preset === 'CUSTOM'" label="自定义符号">
      <TextInput v-model="currencySettings.custom" />
    </Active>
    <Active v-if="currencySettings.preset !== 'DEFAULT'" label="位置">
      <SelectInput v-model="currencySettings.position" :options="currencyPosition" />
    </Active>
    <Active
      v-if="currencySettings.preset !== 'DEFAULT'"
      label="间距"
      tooltip="符号和数值之间的空格。">
      <SelectInput v-model="currencySettings.spacing" :options="currencySpacing" />
    </Active>
  </form>
  <SectionHeader>消耗品预警</SectionHeader>
  <form>
    <Active
      label="红色"
      tooltip="消耗品剩余天数低于该值时显示红色（XIT BURN 与 FLEET 基地天数同用）。">
      <NumberInput v-model="userData.settings.burn.red" />
    </Active>
    <Active
      label="黄色"
      tooltip="消耗品剩余天数低于该值时显示黄色（XIT BURN 与 FLEET 基地天数同用）。">
      <NumberInput v-model="userData.settings.burn.yellow" />
    </Active>
    <Active label="补给" tooltip="XIT BURN 中'需要'列的目标补给天数。">
      <NumberInput v-model="userData.settings.burn.resupply" />
    </Active>
  </form>
  <SectionHeader>桌面通知</SectionHeader>
  <form>
    <Commands>
      <PrunButton primary @click="openDesktopNotifications">打开 XIT DNOT 设置</PrunButton>
    </Commands>
  </form>
  <p :class="$style.notificationHint">
    在 XIT DNOT 中勾选要推送到桌面的通知类型，只有勾选的类型才会推送。
  </p>
  <SectionHeader>
    左侧边栏按钮
    <Tooltip
      :class="$style.tooltip"
      tooltip="在左侧边栏创建快捷键。第一个值是显示内容，第二个是命令。" />
  </SectionHeader>
  <form v-draggable="[userData.settings.sidebar, grip.draggable]">
    <Active
      v-for="(button, i) in userData.settings.sidebar"
      :key="objectId(button)"
      :label="`Button ${i + 1}`"
      :class="$style.sidebarRow">
      <div :class="$style.sidebarInputPair">
        <GripChar :class="[$style.grip, grip.class]" />
        <TextInput v-model="button[0]" :class="$style.sidebarInput" />
        <TextInput v-model="button[1]" :class="$style.sidebarInput" />
        <PrunButton danger @click="deleteSidebarButton(i)">x</PrunButton>
      </div>
    </Active>
  </form>
  <form>
    <Commands>
      <PrunButton primary @click="confirmResetSidebar">重置</PrunButton>
      <PrunButton primary @click="addSidebarButton">添加</PrunButton>
    </Commands>
  </form>
  <SectionHeader>隐私与数据上报</SectionHeader>
  <form>
    <Active
      label="启动在线上报"
      tooltip-position="top"
      tooltip="默认关闭。开启后，每次加载游戏时会向组织看板服务器（prun.kilmer.cn）发送当前 PrUn 用户名与公司代码，用于统计扩展在线用户数；关闭时不发送任何请求。">
      <RadioItem v-model="reportUserOnStartup">启用</RadioItem>
    </Active>
  </form>
  <CloudSyncSection :busy="isSaving" @busy-change="isCloudSyncBusy = $event" />
  <SectionHeader>导入/导出</SectionHeader>
  <form>
    <Commands>
      <PrunButton primary :disabled="isStorageBusy" @click="importUserDataAndReload">
        导入用户数据
      </PrunButton>
      <PrunButton primary @click="exportUserData">导出用户数据</PrunButton>
    </Commands>
  </form>
  <div v-if="importWarning.length > 0" :class="$style.importWarning">
    <div>{{ importWarning }}</div>
    <PrunButton primary @click="reloadPage">立即重载</PrunButton>
  </div>
  <div v-if="saveErrorSection === 'import' && saveError.length > 0" :class="$style.saveError">
    {{ saveError }}
  </div>
  <template v-if="backups.length > 0">
    <SectionHeader>备份</SectionHeader>
    <form>
      <Commands
        v-for="backup in backups"
        :key="backup.timestamp"
        :label="ddmmyyyy(backup.timestamp) + ' ' + hhmm(backup.timestamp)">
        <PrunButton primary @click="downloadBackup(backup.data, backup.timestamp)">
          导出
        </PrunButton>
        <PrunButton
          primary
          :disabled="isStorageBusy"
          @click="restoreBackupAndReload($event, backup.data)">
          恢复
        </PrunButton>
        <PrunButton danger @click="confirmDeleteBackup($event, backup)">删除</PrunButton>
      </Commands>
    </form>
    <div v-if="backupWarning.length > 0" :class="$style.importWarning">
      <div>{{ backupWarning }}</div>
      <PrunButton primary @click="reloadPage">立即重载</PrunButton>
    </div>
    <div v-if="saveErrorSection === 'backup' && saveError.length > 0" :class="$style.saveError">
      {{ saveError }}
    </div>
  </template>
  <SectionHeader>危险区域</SectionHeader>
  <form>
    <Commands>
      <PrunButton danger :disabled="isStorageBusy" @click="confirmResetAllData"
        >重置所有数据</PrunButton
      >
    </Commands>
  </form>
  <div v-if="saveErrorSection === 'reset' && saveError.length > 0" :class="$style.saveError">
    {{ saveError }}
  </div>
</template>

<style module>
.notificationHint {
  font-size: 12px;
  line-height: 1.6;
  margin: 4px 0 12px;
}

.tooltip {
  float: revert;
  font-size: 12px;
  margin-top: -4px;
}

.sidebarInputPair {
  display: flex;
  justify-content: flex-end;
  column-gap: 10px;
}

.sidebarInput {
  width: 40%;
}

.sidebarInput input {
  width: 100%;
}

.grip {
  cursor: move;
  transition: opacity 0.2s ease-in-out;
  opacity: 0;
}

.sidebarRow:hover .grip {
  opacity: 1;
}

.saveError {
  color: rgb(217, 83, 79);
  font-size: 12px;
  padding: 4px 0;
}

.importWarning {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  color: #d9822b;
  font-size: 12px;
  line-height: 1.5;
  padding: 6px 0;
}
</style>
