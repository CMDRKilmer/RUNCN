<script setup lang="ts">
import SectionHeader from '@src/components/SectionHeader.vue';
import PrunButton from '@src/components/PrunButton.vue';
import Active from '@src/components/forms/Active.vue';
import Passive from '@src/components/forms/Passive.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import TextInput from '@src/components/forms/TextInput.vue';
import Commands from '@src/components/forms/Commands.vue';
import { showConfirmationOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { userData } from '@src/store/user-data';
import {
  MCP_MAX_PORT,
  MCP_MIN_PORT,
  generateMcpToken,
  isValidMcpPort,
  mcpBridge,
  type McpConnectionStatus,
} from '@src/infrastructure/mcp';

const settings = computed(() => userData.settings.mcp);

if (settings.value.token.length === 0) {
  settings.value.token = generateMcpToken();
}

const showToken = ref(false);
const tokenCopied = ref(false);
const configCopied = ref(false);
let tokenCopyTimer: ReturnType<typeof setTimeout> | null = null;
let configCopyTimer: ReturnType<typeof setTimeout> | null = null;

const statusLabelMap: Record<McpConnectionStatus, string> = {
  disabled: '未启用',
  connecting: '连接中',
  connected: '已连接',
  disconnected: '未连接',
  auth_failed: '鉴权失败',
};

const statusLabel = computed(() => statusLabelMap[mcpBridge.status.value]);

const registeredToolCount = computed(() => mcpBridge.listRegisteredTools().length);

const portModel = computed<number | undefined>({
  get: () => settings.value.port,
  set: value => {
    if (value !== undefined && isValidMcpPort(value)) {
      settings.value.port = value;
    }
  },
});

const maskedToken = computed(() => {
  const token = settings.value.token;
  if (token.length <= 8) {
    return '********';
  }
  return `${token.slice(0, 4)}••••••••••••${token.slice(-4)}`;
});

function buildClientConfigJson(tokenValue: string): string {
  const payload = {
    mcpServers: {
      'refined-prun': {
        command: 'node',
        args: ['<repo>/mcp/dist/index.js'],
        env: {
          RPRUN_MCP_PORT: String(settings.value.port),
          RPRUN_MCP_TOKEN: tokenValue,
        },
      },
    },
  };
  return JSON.stringify(payload, null, 2);
}

const previewConfigJson = computed(() =>
  buildClientConfigJson(showToken.value ? settings.value.token.trim() : maskedToken.value),
);

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand below when Clipboard API is denied.
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

async function onCopyToken() {
  const ok = await copyText(settings.value.token.trim());
  if (!ok) {
    return;
  }
  tokenCopied.value = true;
  if (tokenCopyTimer !== null) {
    clearTimeout(tokenCopyTimer);
  }
  tokenCopyTimer = setTimeout(() => {
    tokenCopied.value = false;
    tokenCopyTimer = null;
  }, 2000);
}

async function onCopyClientConfig() {
  const ok = await copyText(buildClientConfigJson(settings.value.token.trim()));
  if (!ok) {
    return;
  }
  configCopied.value = true;
  if (configCopyTimer !== null) {
    clearTimeout(configCopyTimer);
  }
  configCopyTimer = setTimeout(() => {
    configCopied.value = false;
    configCopyTimer = null;
  }, 2000);
}

function onRegenerateToken(ev: Event) {
  showConfirmationOverlay(
    ev,
    () => {
      settings.value.token = generateMcpToken();
    },
    {
      message:
        '重新生成 Token 后，原有 MCP 客户端连接将失效，需要同步更新客户端环境变量。确定继续？',
      confirmLabel: '重新生成',
    },
  );
}

function onReconnect() {
  mcpBridge.reconnect();
}

onBeforeUnmount(() => {
  if (tokenCopyTimer !== null) {
    clearTimeout(tokenCopyTimer);
  }
  if (configCopyTimer !== null) {
    clearTimeout(configCopyTimer);
  }
});
</script>

<template>
  <SectionHeader>连接状态</SectionHeader>
  <form>
    <Passive label="桥接状态">
      <div :class="$style.statusRow">
        <span :class="[$style.badge, $style[`badge_${mcpBridge.status.value}`]]">
          {{ statusLabel }}
        </span>
        <span :class="$style.metaText">已处理请求：{{ mcpBridge.requestCount.value }}</span>
        <span :class="$style.metaText">工具：{{ registeredToolCount }}</span>
        <PrunButton primary inline :disabled="!settings.enabled" @click="onReconnect">
          重连
        </PrunButton>
      </div>
    </Passive>
  </form>
  <div v-if="mcpBridge.lastError.value !== undefined" :class="$style.errorBox">
    {{ mcpBridge.lastError.value }}
  </div>

  <SectionHeader>桥接开关与权限</SectionHeader>
  <form>
    <Active
      label="启用 MCP 桥接"
      tooltip-position="top"
      tooltip="仅连接本机 127.0.0.1 的本地 MCP Server，不向任何公网地址发送数据。">
      <RadioItem v-model="settings.enabled">启用</RadioItem>
    </Active>
  </form>
  <p :class="$style.hint">
    默认关闭。开启后，本机运行的 AI Agent 可通过本地 WebSocket 桥接查询基地信息（建筑 / 劳动力 /
    生产 / 仓储 / 消耗）与 XIT FLEET 调度状态，并进行单趟环线与循环航线规划、缺口采购计算与预览。
  </p>

  <form>
    <Active
      label="允许 FLEET 写操作"
      tooltip-position="top"
      tooltip="高危权限。允许 Agent 创建/管理原生 RT 航线、自动执行 FLEET 缺口采购以及修改 FLEET 调度配置。">
      <RadioItem v-model="settings.allowWrite">允许写操作</RadioItem>
    </Active>
  </form>
  <div :class="[$style.warningBox, { [$style.warningBoxActive]: settings.allowWrite }]">
    <strong>⚠ 高危权限与服务条款（ToS）风险提示</strong>
    <div :class="$style.warningBody">
      开启后，本地 Agent 将获得 XIT FLEET 写操作权限：可通过原生航线协议创建、修改、分配或删除 RT
      航线，自动执行出发地缺口采购包（XIT FLEETACT），以及修改基地分组、产物与调度配置。
      无人值守或高频自动化操作可能违反 Prosperous Universe 服务条款（ToS），错误指令也可能导致
      资产损失（如误下单、误改航线或误分配飞船）。默认关闭，请仅在完全信任本地 Agent
      且自行承担风险时开启。
    </div>
  </div>

  <SectionHeader>连接配置</SectionHeader>
  <form>
    <Active
      label="本地端口"
      tooltip-position="top"
      tooltip="仅绑定 127.0.0.1，范围 1024-65535，默认 24785。修改后需与 MCP Server 的 RPRUN_MCP_PORT 一致。">
      <NumberInput
        v-model="portModel"
        :min="MCP_MIN_PORT"
        :max="MCP_MAX_PORT"
        integer
        placeholder="24785" />
    </Active>
    <Active
      label="鉴权 Token"
      tooltip-position="top"
      tooltip="本地桥接握手密钥，防止本机其他进程连接。需配置到 MCP Server 的 RPRUN_MCP_TOKEN。">
      <div :class="$style.tokenRow">
        <TextInput
          v-model="settings.token"
          :type="showToken ? 'text' : 'password'"
          :class="$style.tokenInput" />
        <PrunButton dark inline @click="showToken = !showToken">
          {{ showToken ? '隐藏' : '显示' }}
        </PrunButton>
        <PrunButton primary inline @click="onCopyToken">
          {{ tokenCopied ? '已复制' : '复制' }}
        </PrunButton>
        <PrunButton danger inline @click="onRegenerateToken">重新生成</PrunButton>
      </div>
    </Active>
  </form>

  <SectionHeader>MCP 客户端配置</SectionHeader>
  <div :class="$style.configSection">
    <p :class="$style.hint">
      将下方 JSON 添加到你的 AI 客户端 MCP 配置中，并把
      <code>&lt;repo&gt;</code> 替换为本仓库绝对路径
      <template v-if="!showToken">（点击下方按钮复制时会自动填入真实 Token）</template>。
    </p>
    <pre :class="$style.codeBlock">{{ previewConfigJson }}</pre>
    <form>
      <Commands>
        <PrunButton primary @click="onCopyClientConfig">
          {{ configCopied ? '已复制配置 JSON' : '一键复制 MCP 客户端配置 JSON' }}
        </PrunButton>
      </Commands>
    </form>
  </div>
</template>

<style module>
.statusRow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.badge {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 2px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
}

.badge_disabled {
  background: rgba(136, 136, 136, 0.2);
  color: #999;
}

.badge_connecting {
  background: rgba(217, 130, 43, 0.2);
  color: #d9822b;
}

.badge_connected {
  background: rgba(92, 184, 92, 0.2);
  color: #98c379;
}

.badge_disconnected {
  background: rgba(217, 130, 43, 0.16);
  color: #d9822b;
}

.badge_auth_failed {
  background: rgba(217, 83, 79, 0.22);
  color: rgb(217, 83, 79);
}

.metaText {
  color: #8a9aa8;
  font-size: 11px;
}

.errorBox {
  margin: 4px 6px 8px;
  padding: 6px 8px;
  border-left: 3px solid rgb(217, 83, 79);
  background: rgba(217, 83, 79, 0.12);
  color: rgb(217, 83, 79);
  font-size: 12px;
  line-height: 1.5;
}

.hint {
  margin: 4px 6px 10px;
  color: #888;
  font-size: 12px;
  line-height: 1.5;
}

.warningBox {
  margin: 6px 6px 12px;
  padding: 8px 10px;
  border-left: 3px solid #d9822b;
  background: rgba(217, 130, 43, 0.12);
  color: #d9822b;
  font-size: 12px;
  line-height: 1.5;
}

.warningBoxActive {
  border-left-color: rgb(217, 83, 79);
  background: rgba(217, 83, 79, 0.14);
  color: rgb(217, 83, 79);
}

.warningBody {
  margin-top: 4px;
  color: #b3b3b3;
}

.tokenRow {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
}

.tokenInput {
  flex: 1 1 auto;
  min-width: 120px;
}

.tokenInput input {
  width: 100%;
}

.configSection {
  margin: 0 0 8px;
}

.codeBlock {
  margin: 6px 6px 8px;
  padding: 8px 10px;
  background: rgba(0, 0, 0, 0.25);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 2px;
  font-size: 11px;
  line-height: 1.45;
  overflow-x: auto;
  user-select: text;
  white-space: pre;
}
</style>
