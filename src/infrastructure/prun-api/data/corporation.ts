import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import {
  onActionAck,
  onApiMessage,
  onApiMessageForce,
} from '@src/infrastructure/prun-api/data/api-messages';
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import { companyContextId } from '@src/infrastructure/prun-api/data/user-data';
import { sendServerMessage } from '@src/infrastructure/prun-api/socket-io-middleware';

const CORP_REQUEST_TIMEOUT_MS = 10_000;

export const corporationStore = shallowRef<PrunApi.CorporationData | undefined>(undefined);

const corporationId = ref<string | undefined>(undefined);
const projects = shallowRef<PrunApi.CorporationProject[]>([]);
const fetched = ref(false);
const loading = ref(false);

let pendingCorpActionId: string | undefined;
let pendingProjectsActionId: string | undefined;
let lastForcedCorpActionId: string | undefined;
let lastForcedProjectsActionId: string | undefined;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;

function clearPendingTimer() {
  if (pendingTimer !== undefined) {
    clearTimeout(pendingTimer);
    pendingTimer = undefined;
  }
}

function finishProjectsRequest() {
  pendingProjectsActionId = undefined;
  loading.value = false;
  clearPendingTimer();
}

function applyCorporationData(data: PrunApi.CorporationData, actionId?: string) {
  const isOwnRequest = actionId !== undefined && actionId === pendingCorpActionId;
  const myCompanyId = companyStore.value?.id;
  const isMember =
    myCompanyId !== undefined &&
    Array.isArray(data.shareholders) &&
    data.shareholders.some(s => s.company?.id === myCompanyId);
  if (!isOwnRequest && !isMember) {
    return;
  }
  if (isOwnRequest) {
    pendingCorpActionId = undefined;
  }
  corporationStore.value = data;
  corporationId.value = data.id;
}

function applyCorporationProjectsData(data: PrunApi.CorporationProjectsData, actionId?: string) {
  const isOwnRequest = actionId !== undefined && actionId === pendingProjectsActionId;
  if (
    !isOwnRequest &&
    (corporationId.value === undefined || data.corporationId !== corporationId.value)
  ) {
    return;
  }
  corporationId.value = data.corporationId;
  projects.value = Array.isArray(data.projects) ? [...data.projects] : [];
  fetched.value = true;
  if (isOwnRequest) {
    finishProjectsRequest();
  }
}

function applyCorporationProjectUpdate(data: PrunApi.CorporationProject) {
  const idx = projects.value.findIndex(p => p.id === data.id);
  if (idx < 0) {
    return;
  }
  const next = [...projects.value];
  next[idx] = data;
  projects.value = next;
}

function resetState() {
  corporationStore.value = undefined;
  corporationId.value = undefined;
  projects.value = [];
  fetched.value = false;
  loading.value = false;
  pendingCorpActionId = undefined;
  pendingProjectsActionId = undefined;
  lastForcedCorpActionId = undefined;
  lastForcedProjectsActionId = undefined;
  clearPendingTimer();
}

onApiMessage({
  CLIENT_CONNECTION_OPENED() {
    resetState();
  },
  CORPORATION_DATA(data: PrunApi.CorporationData, actionId?: string) {
    if (actionId !== undefined && actionId === lastForcedCorpActionId) {
      lastForcedCorpActionId = undefined;
      return;
    }
    applyCorporationData(data, actionId);
  },
  CORPORATION_PROJECTS_DATA(data: PrunApi.CorporationProjectsData, actionId?: string) {
    if (actionId !== undefined && actionId === lastForcedProjectsActionId) {
      lastForcedProjectsActionId = undefined;
      return;
    }
    applyCorporationProjectsData(data, actionId);
  },
  CORPORATION_PROJECT_DATA(data: PrunApi.CorporationProject) {
    applyCorporationProjectUpdate(data);
  },
});

onApiMessageForce({
  CORPORATION_DATA(data: PrunApi.CorporationData, actionId?: string) {
    if (actionId !== undefined && actionId === pendingCorpActionId) {
      lastForcedCorpActionId = actionId;
      applyCorporationData(data, actionId);
    }
  },
  CORPORATION_PROJECTS_DATA(data: PrunApi.CorporationProjectsData, actionId?: string) {
    if (actionId !== undefined && actionId === pendingProjectsActionId) {
      lastForcedProjectsActionId = actionId;
      applyCorporationProjectsData(data, actionId);
    }
  },
});

onActionAck(ack => {
  if (ack.actionId === undefined) {
    return;
  }
  if (ack.actionId === pendingCorpActionId && (ack.status !== 0 || ack.message == null)) {
    pendingCorpActionId = undefined;
    if (ack.message == null) {
      corporationStore.value = undefined;
    }
  }
  if (ack.actionId === pendingProjectsActionId && (ack.status !== 0 || ack.message == null)) {
    if (ack.message == null) {
      // 玩家未加入集团或服务端返回明确空回执：清空旧集团状态并标记已完成以免无限等待
      corporationStore.value = undefined;
      corporationId.value = undefined;
      projects.value = [];
      fetched.value = true;
    }
    // 非空错误回执（status !== 0 且 message != null）视为请求失败：不标为已确认无总部，允许后续重试恢复
    finishProjectsRequest();
  }
});

/**
 * 静默向游戏服务端拉取玩家所在集团信息与集团项目（含已完成 HQ 所在星球）。
 * 协议字段来自真实录包：`CORPORATION_GET_DATA` / `CORPORATION_GET_PROJECTS_DATA`。
 */
export function requestCorporationData(force = false): boolean {
  if (!force && (fetched.value || loading.value)) {
    return false;
  }
  const contextId = companyContextId.value ?? companyStore.value?.id;
  if (!contextId) {
    return false;
  }
  const corpActionId = crypto.randomUUID();
  const projectsActionId = crypto.randomUUID();
  const sentProjects = sendServerMessage({
    messageType: 'CORPORATION_GET_PROJECTS_DATA',
    payload: { actionId: projectsActionId },
    contextId,
  });
  if (!sentProjects) {
    return false;
  }
  loading.value = true;
  pendingProjectsActionId = projectsActionId;
  if (
    sendServerMessage({
      messageType: 'CORPORATION_GET_DATA',
      payload: { actionId: corpActionId },
      contextId,
    })
  ) {
    pendingCorpActionId = corpActionId;
  }
  clearPendingTimer();
  pendingTimer = setTimeout(() => {
    pendingCorpActionId = undefined;
    finishProjectsRequest();
  }, CORP_REQUEST_TIMEOUT_MS);
  return true;
}

/** 已建成的集团总部项目（按完成时间取最新一条）。 */
export const corporationHqProject = computed<PrunApi.CorporationProject | undefined>(() => {
  const completed = projects.value.filter(
    p => p.type === 'HQ' && p.completionDate != null && Number.isFinite(p.completionDate.timestamp),
  );
  if (completed.length === 0) {
    return undefined;
  }
  return completed.reduce((latest, cur) =>
    (cur.completionDate?.timestamp ?? 0) >= (latest.completionDate?.timestamp ?? 0) ? cur : latest,
  );
});

export const corporationHqPlanetId = computed(() =>
  getEntityNaturalIdFromAddress(corporationHqProject.value?.address),
);

export const corporationHqPlanetName = computed(() =>
  getEntityNameFromAddress(corporationHqProject.value?.address),
);

export const corporationProjectsStore = {
  corporationId,
  projects,
  fetched,
  loading,
  hqProject: corporationHqProject,
  hqPlanetId: corporationHqPlanetId,
  hqPlanetName: corporationHqPlanetName,
  request: requestCorporationData,
};
