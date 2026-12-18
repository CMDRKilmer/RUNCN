<script setup lang="ts">
import SectionHeader from '@src/components/SectionHeader.vue';
import PrunButton from '@src/components/PrunButton.vue';
import Active from '@src/components/forms/Active.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import Commands from '@src/components/forms/Commands.vue';
import { showConfirmationOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { userData } from '@src/store/user-data';
import {
  downloadBackup,
  exportUserData,
  flushUserDataSaves,
  importUserData,
  resetUserData,
  restoreBackup,
  saveUserData,
} from '@src/infrastructure/storage/user-data-serializer';
import {
  deleteUserDataBackup,
  getUserDataBackups,
  UserDataBackup,
} from '@src/infrastructure/storage/user-data-backup';
import { ddmmyyyy, hhmm } from '@src/utils/format';
import CloudSyncSection from '@src/features/XIT/SET/CloudSyncSection.vue';

const reportUserOnStartup = computed({
  get: () => userData.settings.reportUserOnStartup ?? false,
  set: value => (userData.settings.reportUserOnStartup = value),
});

const backups = computed(() => getUserDataBackups());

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
</script>

<template>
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
