<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import Tooltip from '@src/components/Tooltip.vue';
import Active from '@src/components/forms/Active.vue';
import Passive from '@src/components/forms/Passive.vue';
import Commands from '@src/components/forms/Commands.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import TextInput from '@src/components/forms/TextInput.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import { showConfirmationOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { userData } from '@src/store/user-data';
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import { userDataStore } from '@src/infrastructure/prun-api/data/user-data';
import { getStoredSession } from '@src/infrastructure/org-api/client';
import { resolveApiKey } from '@src/infrastructure/storage/api-key-gateway';
import {
  applyImportedUserData,
  createForcedLocalBackup,
  flushUserDataSaves,
  getSanitizedUserDataSnapshot,
  isUserDataReadOnly,
  saveUserData,
} from '@src/infrastructure/storage/user-data-serializer';
import {
  estimateSanitizedRawBytes,
  packUserDataForSync,
  unpackUserDataFromSync,
} from '@src/infrastructure/sync/config-codec';
import {
  assertUploadAllowed,
  createSyncProvider,
  formatSyncBytes,
  formatSyncError,
  isSignificantlySmaller,
  S3_CORS_EXAMPLE_JSON,
  validateOrgIdentity,
} from '@src/infrastructure/sync/sync-service';
import type { CloudConfigMeta } from '@src/infrastructure/sync/types';
import { ddmmyyyy, hhmm } from '@src/utils/format';

const props = defineProps<{
  busy: boolean;
}>();

const emit = defineEmits<{
  (e: 'busy-change', value: boolean): void;
}>();

const providerOptions: { label: string; value: UserData.CloudSyncProviderId }[] = [
  { label: '琉璃云（prun.kilmer.cn）', value: 'ORG' },
  { label: '自定义 S3（R2 / S3 / MinIO / OSS）', value: 'S3' },
];

function ensureCloudSyncSettings(): UserData.CloudSyncSettings {
  if (userData.settings.cloudSync === undefined) {
    userData.settings.cloudSync = {
      provider: 'ORG',
      s3: {
        endpoint: '',
        region: 'auto',
        bucket: '',
        objectKey: 'refined-prun/user-data.json.gz',
        forcePathStyle: true,
        accessKeyId: '',
        secretAccessKey: '',
      },
    };
  }
  return userData.settings.cloudSync;
}

ensureCloudSyncSettings();

const syncSettings = computed(() => ensureCloudSyncSettings());
const s3Config = computed(() => syncSettings.value.s3);
const isOrgMode = computed(() => syncSettings.value.provider === 'ORG');
const isS3Mode = computed(() => syncSettings.value.provider === 'S3');

const sessionTick = ref(0);
const orgSession = computed(() => {
  void sessionTick.value;
  return getStoredSession();
});

const currentUsername = computed(() => userDataStore.username);
const currentCompanyCode = computed(() => companyStore.value?.code);

const orgIdentityMismatch = computed(() => {
  const session = orgSession.value;
  if (session === null) {
    return false;
  }
  if (
    currentUsername.value === undefined ||
    currentUsername.value.length === 0 ||
    currentCompanyCode.value === undefined ||
    currentCompanyCode.value.length === 0
  ) {
    return false;
  }
  return (
    session.user.prunUsername !== currentUsername.value ||
    session.user.companyCode !== currentCompanyCode.value
  );
});

const readOnlyMode = computed(() => isUserDataReadOnly());

const localWorking = ref(false);
const isBusy = computed(() => props.busy || localWorking.value);

const cloudMeta = ref<CloudConfigMeta | null>(null);
const localSizeBytes = ref<number | null>(null);
const statusMessage = ref('');
const errorMessage = ref('');
const warningMessage = ref('');
const needsManualReload = ref(false);
const showCorsExample = ref(false);
const corsCopied = ref(false);

function setWorking(value: boolean) {
  localWorking.value = value;
  emit('busy-change', value);
}

function clearFeedback() {
  statusMessage.value = '';
  errorMessage.value = '';
  warningMessage.value = '';
  needsManualReload.value = false;
}

function refreshLocalSize() {
  try {
    localSizeBytes.value = estimateSanitizedRawBytes(getSanitizedUserDataSnapshot());
  } catch {
    localSizeBytes.value = null;
  }
}

function refreshSessionState() {
  sessionTick.value++;
}

onMounted(() => {
  refreshSessionState();
  refreshLocalSize();
  window.addEventListener('storage', refreshSessionState);
  window.addEventListener('focus', refreshSessionState);
});

onUnmounted(() => {
  window.removeEventListener('storage', refreshSessionState);
  window.removeEventListener('focus', refreshSessionState);
});

const cloudStatusSummary = computed(() => {
  const meta = cloudMeta.value;
  if (meta === null) {
    return '未查询（点击刷新按钮获取云端信息）';
  }
  if (!meta.exists) {
    return '云端暂无备份';
  }
  const parts: string[] = [];
  if (meta.updatedAt !== undefined) {
    const ts = Date.parse(meta.updatedAt);
    if (!Number.isNaN(ts)) {
      parts.push(`更新于 ${ddmmyyyy(ts)} ${hhmm(ts)}`);
    } else {
      parts.push(`更新于 ${meta.updatedAt}`);
    }
  }
  if (meta.compressedBytes !== undefined && meta.rawSizeBytes !== undefined) {
    parts.push(
      `压缩 ${formatSyncBytes(meta.compressedBytes)} / 原始 ${formatSyncBytes(meta.rawSizeBytes)}`,
    );
  } else if (meta.compressedBytes !== undefined) {
    parts.push(`体积 ${formatSyncBytes(meta.compressedBytes)}`);
  } else if (meta.rawSizeBytes !== undefined) {
    parts.push(`原始 ${formatSyncBytes(meta.rawSizeBytes)}`);
  }
  if (meta.extensionVersion !== undefined && meta.extensionVersion.length > 0) {
    parts.push(`版本 ${meta.extensionVersion}`);
  }
  return parts.length > 0 ? parts.join(' · ') : '已存在云端备份';
});

const canOperateOrg = computed(() => orgSession.value !== null && !orgIdentityMismatch.value);
const canRunSyncActions = computed(() => {
  if (isBusy.value) {
    return false;
  }
  if (isOrgMode.value) {
    return canOperateOrg.value;
  }
  return true;
});

function openOrgPanel() {
  showBuffer('XIT ORG');
}

function reloadPage() {
  window.location.reload();
}

async function onProviderChange() {
  cloudMeta.value = null;
  clearFeedback();
  sessionTick.value++;
  await saveUserData();
}

async function onS3FieldChange() {
  await saveUserData();
}

async function copyCorsExample() {
  try {
    await navigator.clipboard.writeText(S3_CORS_EXAMPLE_JSON);
    corsCopied.value = true;
    setTimeout(() => {
      corsCopied.value = false;
    }, 2000);
  } catch {
    errorMessage.value = '复制到剪贴板失败，请手动选中下方 JSON 复制。';
  }
}

function assertProviderReadyForRead() {
  sessionTick.value++;
  if (isOrgMode.value) {
    validateOrgIdentity(orgSession.value, currentUsername.value, currentCompanyCode.value);
  }
}

function getActiveProvider() {
  return createSyncProvider(syncSettings.value, {
    s3: { resolveSecret: resolveApiKey },
  });
}

async function refreshCloudMeta() {
  if (isBusy.value) {
    return;
  }
  clearFeedback();
  refreshLocalSize();
  setWorking(true);
  try {
    assertProviderReadyForRead();
    const provider = getActiveProvider();
    const meta = await provider.getMeta();
    cloudMeta.value = meta;
    statusMessage.value = meta.exists
      ? isS3Mode.value
        ? '连接测试通过，已获取云端备份信息。'
        : '已刷新云端备份信息。'
      : isS3Mode.value
        ? '连接测试通过，当前对象路径暂无备份，可直接上传。'
        : '已连接琉璃云，当前账号暂无云端备份。';
  } catch (error) {
    sessionTick.value++;
    errorMessage.value = formatSyncError(error);
  } finally {
    setWorking(false);
  }
}

async function onUploadClick(ev: Event) {
  if (isBusy.value) {
    return;
  }
  clearFeedback();
  const anchor = ev.currentTarget instanceof Element ? ev.currentTarget : (ev.target as Element);
  setWorking(true);
  try {
    assertUploadAllowed(isUserDataReadOnly());
    assertProviderReadyForRead();
    const bundle = await packUserDataForSync(getSanitizedUserDataSnapshot(), config.version);
    localSizeBytes.value = bundle.rawSizeBytes;

    const lines: string[] = [
      `即将上传当前全部插件配置到${isOrgMode.value ? '琉璃云' : '自定义 S3'}并覆盖云端旧快照。`,
      `本地体积：原始 ${formatSyncBytes(bundle.rawSizeBytes)}（gzip 压缩后 ${formatSyncBytes(bundle.compressedBytes)}）。`,
    ];
    if (cloudMeta.value?.exists === true) {
      lines.push(`当前云端：${cloudStatusSummary.value}。`);
    }
    if (isSignificantlySmaller(bundle.rawSizeBytes, cloudMeta.value?.rawSizeBytes)) {
      lines.push('⚠ 警告：当前本地配置体积远小于云端备份，请确认未在空白/新装浏览器中误点上传！');
    }
    lines.push('注：翻译 API Key 与 S3 Secret Key 不会上传。');

    setWorking(false);
    showConfirmationOverlay(
      anchor,
      () => {
        void executeUpload(bundle);
      },
      {
        message: lines.join('\n'),
        confirmLabel: '确认上传覆盖',
      },
    );
  } catch (error) {
    setWorking(false);
    sessionTick.value++;
    errorMessage.value = formatSyncError(error);
  }
}

async function executeUpload(bundle: Awaited<ReturnType<typeof packUserDataForSync>>) {
  if (isBusy.value) {
    return;
  }
  clearFeedback();
  setWorking(true);
  try {
    assertUploadAllowed(isUserDataReadOnly());
    assertProviderReadyForRead();
    const provider = getActiveProvider();
    const meta = await provider.upload(bundle);
    cloudMeta.value = meta;
    statusMessage.value = `上传成功（原始 ${formatSyncBytes(bundle.rawSizeBytes)}，压缩 ${formatSyncBytes(bundle.compressedBytes)}）。`;
  } catch (error) {
    sessionTick.value++;
    errorMessage.value = formatSyncError(error);
  } finally {
    setWorking(false);
  }
}

function onPullClick(ev: Event) {
  if (isBusy.value) {
    return;
  }
  clearFeedback();
  try {
    assertProviderReadyForRead();
  } catch (error) {
    errorMessage.value = formatSyncError(error);
    return;
  }

  const lines: string[] = [
    `确定要从${isOrgMode.value ? '琉璃云' : '自定义 S3'}拉取配置并覆盖当前本地数据吗？`,
    '覆盖前会自动创建一条本地备份快照；本机已保存的翻译 API Key 与同步设置将被保留；完成后页面将自动重载。',
  ];
  if (cloudMeta.value?.exists === true) {
    lines.push(`云端快照：${cloudStatusSummary.value}。`);
  }

  showConfirmationOverlay(
    ev,
    () => {
      void executePull();
    },
    {
      message: lines.join('\n'),
      confirmLabel: '确认拉取覆盖',
    },
  );
}

async function executePull() {
  if (isBusy.value) {
    return;
  }
  clearFeedback();
  setWorking(true);
  try {
    assertProviderReadyForRead();
    const provider = getActiveProvider();
    const downloaded = await provider.download();
    const rawData = await unpackUserDataFromSync(downloaded.bytes, downloaded.meta.sha256);

    if (!isUserDataReadOnly()) {
      const backupOk = createForcedLocalBackup();
      if (!backupOk) {
        errorMessage.value =
          '拉取前创建本地兜底备份失败（浏览器 localStorage 可能已满），已中止覆盖。请先手动导出备份或删除旧备份后重试。';
        return;
      }
    }

    const result = await applyImportedUserData(rawData, { preserveLocalCloudSync: true });
    if (result === null) {
      return;
    }

    const saved = await saveUserData({
      skipSecretKeysSave: !result.hasValidImportedSecrets,
      allowOverwriteOnLoadFailure: true,
    });
    if (!saved || !(await flushUserDataSaves())) {
      errorMessage.value =
        '云端配置已写入内存但保存到本地存储失败，已取消自动重载，请重试或先导出备份。';
      return;
    }

    cloudMeta.value = downloaded.meta;
    if (result.skippedSecretProviders.length > 0) {
      warningMessage.value = `云端配置已拉取并保存，以下项目的旧会话密钥未导入（已保留本机密钥）：${result.skippedSecretProviders.join('、')}。请点击立即重载生效。`;
      needsManualReload.value = true;
      return;
    }

    window.location.reload();
  } catch (error) {
    sessionTick.value++;
    errorMessage.value = formatSyncError(error);
  } finally {
    setWorking(false);
  }
}

function onDeleteCloudClick(ev: Event) {
  if (isBusy.value) {
    return;
  }
  clearFeedback();
  try {
    assertProviderReadyForRead();
  } catch (error) {
    errorMessage.value = formatSyncError(error);
    return;
  }

  showConfirmationOverlay(
    ev,
    () => {
      void executeDeleteCloud();
    },
    {
      message: `确定要删除${isOrgMode.value ? '琉璃云' : '自定义 S3'}上的配置备份吗？本地数据不受影响。`,
      confirmLabel: '确认删除云端',
    },
  );
}

async function executeDeleteCloud() {
  if (isBusy.value) {
    return;
  }
  clearFeedback();
  setWorking(true);
  try {
    assertProviderReadyForRead();
    const provider = getActiveProvider();
    await provider.remove();
    cloudMeta.value = { exists: false };
    statusMessage.value = '已删除云端配置备份。';
  } catch (error) {
    sessionTick.value++;
    errorMessage.value = formatSyncError(error);
  } finally {
    setWorking(false);
  }
}
</script>

<template>
  <SectionHeader>
    云端配置同步
    <Tooltip
      :class="$style.tooltip"
      tooltip="仅手动触发，同步全量 userData（含财务历史）。翻译 API Key 与 S3 Secret Key 仅保留本地加密存储，不会上传。" />
  </SectionHeader>
  <form>
    <Active
      label="同步方式"
      tooltip-position="top"
      tooltip="可选琉璃云（复用 XIT ORG 账号）或自定义 S3 兼容存储（R2 / AWS S3 / MinIO / OSS / COS）。">
      <SelectInput
        v-model="syncSettings.provider"
        :options="providerOptions"
        @update:model-value="onProviderChange" />
    </Active>

    <template v-if="isOrgMode">
      <Passive label="琉璃云账号">
        <span v-if="orgSession !== null">
          {{ orgSession.user.prunUsername }} [{{ orgSession.user.companyCode }}]
        </span>
        <span v-else :class="$style.muted">未登录（需在 XIT ORG 登录）</span>
      </Passive>
      <Commands v-if="orgSession === null">
        <PrunButton primary @click="openOrgPanel">打开 XIT ORG 登录</PrunButton>
        <PrunButton neutral @click="refreshSessionState">已登录，刷新状态</PrunButton>
      </Commands>
      <div v-if="orgIdentityMismatch" :class="$style.warningBox">
        当前 PrUn 账号（{{ currentUsername }} / {{ currentCompanyCode }}）与琉璃云已登录账号（{{
          orgSession?.user.prunUsername
        }}
        / {{ orgSession?.user.companyCode }}）不一致，已阻止同步以防误覆盖。
      </div>
    </template>

    <template v-if="isS3Mode">
      <Active
        label="Endpoint"
        tooltip-position="top"
        tooltip="S3 兼容服务根地址，例如 https://<account>.r2.cloudflarestorage.com 或 https://s3.ap-northeast-1.amazonaws.com。">
        <TextInput
          v-model="s3Config.endpoint"
          placeholder="https://<account>.r2.cloudflarestorage.com"
          @focusout="onS3FieldChange"
          @keyup.enter="onS3FieldChange" />
      </Active>
      <Active
        label="Region"
        tooltip-position="top"
        tooltip="存储桶所在区域；Cloudflare R2 填 auto，AWS/OSS/COS 填对应区域代码。">
        <TextInput
          v-model="s3Config.region"
          placeholder="auto"
          @focusout="onS3FieldChange"
          @keyup.enter="onS3FieldChange" />
      </Active>
      <Active label="Bucket" tooltip-position="top" tooltip="用于存放配置备份的对象存储桶名称。">
        <TextInput
          v-model="s3Config.bucket"
          placeholder="my-rprun-sync"
          @focusout="onS3FieldChange"
          @keyup.enter="onS3FieldChange" />
      </Active>
      <Active
        label="对象路径"
        tooltip-position="top"
        tooltip="桶内保存的文件路径（gzip 压缩），例如 refined-prun/user-data.json.gz。">
        <TextInput
          v-model="s3Config.objectKey"
          placeholder="refined-prun/user-data.json.gz"
          @focusout="onS3FieldChange"
          @keyup.enter="onS3FieldChange" />
      </Active>
      <Active
        label="路径风格"
        tooltip-position="top"
        tooltip="Path-Style（endpoint/bucket/key）兼容大多数 R2 / MinIO / 自建 S3；关闭则使用 Virtual-Hosted-Style（bucket.endpoint/key）。">
        <RadioItem v-model="s3Config.forcePathStyle" @update:model-value="onS3FieldChange">
          启用 Path-Style
        </RadioItem>
      </Active>
      <Active label="Access Key ID" tooltip-position="top" tooltip="S3 访问密钥 ID。">
        <TextInput
          v-model="s3Config.accessKeyId"
          @focusout="onS3FieldChange"
          @keyup.enter="onS3FieldChange" />
      </Active>
      <Active
        label="Secret Access Key"
        tooltip-position="top"
        tooltip="S3 私有密钥。仅保存在本地加密密钥通道中，绝不写入明文备份或上传云端。">
        <TextInput
          v-model="s3Config.secretAccessKey"
          type="password"
          @focusout="onS3FieldChange"
          @keyup.enter="onS3FieldChange" />
      </Active>
      <Commands label="CORS 帮助">
        <PrunButton neutral @click="showCorsExample = !showCorsExample">
          {{ showCorsExample ? '收起 CORS 配置示例' : '查看 CORS 配置示例' }}
        </PrunButton>
        <PrunButton v-if="showCorsExample" primary @click="copyCorsExample">
          {{ corsCopied ? '已复制' : '复制 JSON' }}
        </PrunButton>
      </Commands>
      <div v-if="showCorsExample" :class="$style.corsBox">
        <div :class="$style.corsHint">
          扩展在游戏页面内直连 S3（不申请全局主机权限），请在存储桶 CORS 规则中放行
          <code>https://apex.prosperousuniverse.com</code>：
        </div>
        <pre :class="$style.corsPre">{{ S3_CORS_EXAMPLE_JSON }}</pre>
      </div>
    </template>

    <Passive label="云端状态">
      <span>{{ cloudStatusSummary }}</span>
    </Passive>
    <Passive label="本地预估体积">
      <span>{{ localSizeBytes !== null ? formatSyncBytes(localSizeBytes) : '-' }}</span>
    </Passive>
    <Commands>
      <PrunButton neutral :disabled="!canRunSyncActions" @click="refreshCloudMeta">
        {{ isS3Mode ? '刷新/测试连接' : '刷新状态' }}
      </PrunButton>
      <PrunButton primary :disabled="!canRunSyncActions || readOnlyMode" @click="onUploadClick">
        上传到云端
      </PrunButton>
      <PrunButton primary :disabled="!canRunSyncActions" @click="onPullClick">
        从云端拉取
      </PrunButton>
      <PrunButton
        v-if="cloudMeta?.exists === true"
        danger
        :disabled="!canRunSyncActions"
        @click="onDeleteCloudClick">
        删除云端
      </PrunButton>
    </Commands>
  </form>

  <div v-if="readOnlyMode" :class="$style.warningBox">
    当前处于本地存储只读降级模式，已禁用「上传到云端」以防覆盖正常云端备份；你可以点击「从云端拉取」恢复配置。
  </div>
  <div v-if="statusMessage.length > 0" :class="$style.statusOk">{{ statusMessage }}</div>
  <div v-if="warningMessage.length > 0" :class="$style.warningBox">
    <div>{{ warningMessage }}</div>
    <PrunButton v-if="needsManualReload" primary @click="reloadPage">立即重载</PrunButton>
  </div>
  <div v-if="errorMessage.length > 0" :class="$style.errorBox">{{ errorMessage }}</div>
</template>

<style module>
.tooltip {
  float: revert;
  font-size: 12px;
  margin-top: -4px;
}

.muted {
  color: #999;
}

.statusOk {
  color: #5cb85c;
  font-size: 12px;
  line-height: 1.5;
  padding: 4px 0;
}

.errorBox {
  color: rgb(217, 83, 79);
  font-size: 12px;
  line-height: 1.5;
  padding: 4px 0;
}

.warningBox {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  color: #d9822b;
  font-size: 12px;
  line-height: 1.5;
  padding: 6px 0;
}

.corsBox {
  margin: 6px 0 8px;
  padding: 8px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(0, 0, 0, 0.25);
  font-size: 11px;
  line-height: 1.5;
}

.corsHint {
  color: #b3b3b3;
  margin-bottom: 6px;
}

.corsPre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-all;
  font-family: monospace;
  font-size: 11px;
  color: #d4d4d4;
}
</style>
