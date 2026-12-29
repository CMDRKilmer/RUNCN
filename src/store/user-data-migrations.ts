/* eslint-disable @typescript-eslint/no-explicit-any */
import { migrateVersionedUserData } from '@src/store/user-data-versioned-migrations';
import removeArrayElement from '@src/utils/remove-array-element';

type Migration = [id: string, migration: (userData: any) => void];
// 检查点标记表示其之前的所有迁移已应用。
// 如果用户数据包含检查点 ID，则可以裁剪之前的单独 ID。
// 新的检查点会替代旧的检查点。
type Checkpoint = [id: string];
type MigrationEntry = Migration | Checkpoint;

function isCheckpoint(entry: MigrationEntry): entry is Checkpoint {
  return entry.length === 1;
}

// 将旧版 FLEET 派遣配置归一为当前 schema：
// materialFilter（字符串）拆分为 consumablesOnly / includeConsumables / cxBuy，
// 数字型 repAdvance 归一为 BRA 三档。
function normalizeDispatchBaseConfigs(configs: Record<string, any>) {
  for (const naturalId of Object.keys(configs)) {
    const config = configs[naturalId];
    if (config === null || typeof config !== 'object') {
      continue;
    }
    if (
      config.consumablesOnly === undefined ||
      config.includeConsumables === undefined ||
      config.cxBuy === undefined ||
      config.materialFilter !== undefined
    ) {
      const legacy = config.materialFilter;
      config.consumablesOnly ??= legacy === 'Workforce';
      config.includeConsumables ??= legacy !== 'Production';
      config.cxBuy ??= true;
      delete config.materialFilter;
    }
    if (config.repAdvance !== 'now' && config.repAdvance !== '24' && config.repAdvance !== '48') {
      config.repAdvance = 'now';
    }
  }
}

// 09.11.2026 当时的全部通知类型快照。
// 迁移必须描述「当时的数据」，禁止 import 会随代码变化的运行时清单。
const DESKTOP_NOTIFICATION_TYPES_20261109 = [
  'ADMIN_CENTER_MOTION_VOTING_STARTED',
  'ADMIN_CENTER_MOTION_PASSED',
  'ADMIN_CENTER_MOTION_ENDED',
  'ADMIN_CENTER_ELECTION_REMINDER',
  'ADMIN_CENTER_ELECTION_STARTED',
  'ADMIN_CENTER_GOVERNOR_ELECTED',
  'ADMIN_CENTER_NO_GOVERNOR_ELECTED',
  'ADMIN_CENTER_RUN_SUCCEEDED',
  'CONTRACT_CONDITION_FULFILLED',
  'CONTRACT_CONDITION_PICKUP_CONDITION_PENDING',
  'CONTRACT_CONTRACT_BREACHED',
  'CONTRACT_CONTRACT_CANCELLED',
  'CONTRACT_CONTRACT_CLOSED',
  'CONTRACT_CONTRACT_EXTENDED',
  'CONTRACT_CONTRACT_RECEIVED',
  'CONTRACT_CONTRACT_REJECTED',
  'CONTRACT_CONTRACT_TERMINATED',
  'CONTRACT_CONTRACT_TERMINATION_REQUESTED',
  'CONTRACT_DEADLINE_EXCEEDED_WITH_CONTROL',
  'CONTRACT_DEADLINE_EXCEEDED_WITHOUT_CONTROL',
  'COMEX_PICKUP_CONTRACT_CREATED',
  'COMEX_ORDER_FILLED',
  'FOREX_ORDER_FILLED',
  'COMEX_TRADE',
  'FOREX_TRADE',
  'PRODUCTION_ORDER_FINISHED',
  'SITE_EXPERT_DROPPED',
  'SHIPYARD_PROJECT_FINISHED',
  'COGC_PROGRAM_CHANGED',
  'COGC_STATUS_CHANGED',
  'COGC_UPKEEP_STARTED',
  'POPULATION_PROJECT_UPGRADED',
  'PLANETARY_PROJECT_FINISHED',
  'INFRASTRUCTURE_OPERATIONAL_STATE_CHANGED',
  'INFRASTRUCTURE_PROJECT_COMPLETED',
  'INFRASTRUCTURE_UPGRADE_COMPLETED',
  'INFRASTRUCTURE_UPKEEP_PHASE_STARTED',
  'GATEWAY_JUMP_ABORTED_LINK_CHANGED',
  'GATEWAY_JUMP_ABORTED_LINK_NOT_ESTABLISHED',
  'GATEWAY_JUMP_ABORTED_MISSING_FUNDS',
  'GATEWAY_JUMP_ABORTED_NO_CAPACITY',
  'GATEWAY_JUMP_ABORTED_NO_FUEL',
  'GATEWAY_JUMP_ABORTED_NOT_OPERATIONAL',
  'GATEWAY_LINK_ESTABLISHED',
  'GATEWAY_LINK_REQUEST_RECEIVED',
  'GATEWAY_LINK_UNLINKED',
  'SHIP_FLIGHT_ENDED',
  'POPULATION_REPORT_AVAILABLE',
  'LOCAL_MARKET_AD_ACCEPTED',
  'LOCAL_MARKET_AD_EXPIRED',
  'WORKFORCE_LOW_SUPPLIES',
  'WORKFORCE_OUT_OF_SUPPLIES',
  'WORKFORCE_UNSATISFIED',
  'WAREHOUSE_STORE_LOCKED_INSUFFICIENT_FUNDS',
  'WAREHOUSE_STORE_UNLOCKED',
  'CORPORATION_MANAGER_INVITE_ACCEPTED',
  'CORPORATION_MANAGER_INVITE_REJECTED',
  'CORPORATION_MANAGER_SHAREHOLDER_LEFT',
  'CORPORATION_PROJECT_FINISHED',
  'CORPORATION_SHAREHOLDER_DIVIDEND_RECEIVED',
  'CORPORATION_SHAREHOLDER_INVITE_RECEIVED',
  'TUTORIAL_TASK_FINISHED',
  'WELCOME',
  'RELEASE_NOTES',
  'USER_CONVERSION_REMINDER_LICENSE',
  'USER_LICENSE_ABOUT_TO_EXPIRE',
  'USER_LICENSE_EXPIRED',
  'USER_LICENSE_GIFT_RECEIVED',
  'USER_STEAM_REVIEW',
];

interface LegacyFleetRun {
  stops?: { pkgName: string }[];
  finalPkgName?: string;
}

function disableLegacyFleetRouteTriggers(data: {
  chainRuns?: Record<string, LegacyFleetRun>;
  triggers?: UserData.TriggerData[];
}) {
  const packageNames = new Set<string>();
  for (const run of Object.values(data.chainRuns ?? {})) {
    for (const stop of run.stops ?? []) {
      packageNames.add(stop.pkgName);
    }
    if (run.finalPkgName !== undefined) {
      packageNames.add(run.finalPkgName);
    }
  }

  for (const trigger of data.triggers ?? []) {
    if (
      trigger.event.type !== 'FLIGHT_ENDED' ||
      trigger.autoDelete !== true ||
      !trigger.event.ship ||
      !trigger.event.planet
    ) {
      continue;
    }
    // Detached triggers from older runs still carry both generated names.
    const name = trigger.packageName;
    const generatedStop = trigger.name.endsWith(' 环线站') && / (?:Loop|环线) .+/.test(name);
    const generatedReturn =
      trigger.name.endsWith(' 归航卸货') && /^(?:\d+ )?(?:Chain Return|环线归航) .+/.test(name);
    if (packageNames.has(name) || generatedStop || generatedReturn) {
      trigger.enabled = false;
    }
  }
}

function generateMcpTokenHex(): string {
  const bytes = new Uint8Array(16);
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] as number).toString(16).padStart(2, '0');
  }
  return hex;
}

function normalizeSiteIdList(ids: unknown): string[] {
  if (!Array.isArray(ids)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') {
      continue;
    }
    const id = raw.trim().toUpperCase();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

const CHAIN_PRICE_MODES_20261229 = new Set([
  'DEFAULT',
  'VWAP7D',
  'VWAP30D',
  'AVG',
  'ASK',
  'BID',
  'ASK_BID',
]);

function isPlainRecord(value: unknown): value is Record<string, any> {
  return (
    value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
  );
}

function migrateChainPlanToV2(plan: any): any {
  if (!isPlainRecord(plan)) {
    return plan;
  }
  const clamp = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.max(min, Math.min(max, Math.round(v)))
      : fallback;
  const nonNeg = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;

  const normalizeConfig = (src: any) => {
    const raw = isPlainRecord(src) ? src : {};
    const trimmedExchange = typeof raw.exchange === 'string' ? raw.exchange.trim() : '';
    const priceMode =
      typeof raw.priceMode === 'string' && CHAIN_PRICE_MODES_20261229.has(raw.priceMode)
        ? raw.priceMode
        : 'DEFAULT';
    const cfg: Record<string, unknown> = {
      mode: raw.mode === 'output' ? 'output' : 'profit',
      exchange: trimmedExchange || 'IC1',
      priceMode,
      minAvg: nonNeg(raw.minAvg, 100_000),
      minSingle: nonNeg(raw.minSingle, 50_000),
      mktShare: typeof raw.mktShare === 'string' ? raw.mktShare : '0.5',
      minDays: nonNeg(raw.minDays, 7),
      minSelfShare: clamp(raw.minSelfShare, 0, 100, 20),
      buildingCondition: clamp(raw.buildingCondition, 1, 100, 100),
      fillSto: typeof raw.fillSto === 'boolean' ? raw.fillSto : false,
      mergeMine: typeof raw.mergeMine === 'boolean' ? raw.mergeMine : true,
      preferDedicatedBuildings:
        typeof raw.preferDedicatedBuildings === 'boolean' ? raw.preferDedicatedBuildings : false,
      useHq: typeof raw.useHq === 'boolean' ? raw.useHq : true,
      useCorpHq: typeof raw.useCorpHq === 'boolean' ? raw.useCorpHq : true,
      corpHqPlanet: typeof raw.corpHqPlanet === 'string' ? raw.corpHqPlanet : '',
      normalOnly: typeof raw.normalOnly === 'boolean' ? raw.normalOnly : false,
      allowGas: typeof raw.allowGas === 'boolean' ? raw.allowGas : true,
      reqUnemp: typeof raw.reqUnemp === 'boolean' ? raw.reqUnemp : false,
    };
    if (typeof raw.maxJumps === 'number' && Number.isFinite(raw.maxJumps) && raw.maxJumps >= 0) {
      cfg.maxJumps = raw.maxJumps;
    }
    return cfg;
  };

  const normalizeNodeOverrides = (src: unknown) => {
    const out: Record<string, { mode: 'auto' | 'buy' | 'produce'; recipeId?: string }> = {};
    if (!isPlainRecord(src)) {
      return out;
    }
    for (const [key, value] of Object.entries(src)) {
      if (
        isPlainRecord(value) &&
        (value.mode === 'auto' || value.mode === 'buy' || value.mode === 'produce')
      ) {
        out[key] =
          typeof value.recipeId === 'string' && value.recipeId
            ? { mode: value.mode, recipeId: value.recipeId }
            : { mode: value.mode };
      }
    }
    return out;
  };

  // 已是 v2：保持幂等，仅补齐可能缺失的容器字段。
  if (plan.version === 2) {
    const existingSiteIds = normalizeSiteIdList(plan.existingSiteIds);
    const v2: Record<string, unknown> = {
      version: 2,
      id: plan.id,
      name: plan.name,
      savedAt: plan.savedAt,
      targets: Array.isArray(plan.targets) ? plan.targets : [],
      config: normalizeConfig(plan.config),
      existingSiteIds,
      allowNewBases:
        typeof plan.allowNewBases === 'boolean' ? plan.allowNewBases : existingSiteIds.length === 0,
      allowExpandExisting:
        typeof plan.allowExpandExisting === 'boolean' ? plan.allowExpandExisting : false,
      nodeOverrides: normalizeNodeOverrides(plan.nodeOverrides),
      baseOverrides: isPlainRecord(plan.baseOverrides)
        ? JSON.parse(JSON.stringify(plan.baseOverrides))
        : {},
    };
    if (typeof plan.selectedRouteId === 'string' && plan.selectedRouteId) {
      v2.selectedRouteId = plan.selectedRouteId;
    }
    if (plan.baseCount !== undefined) {
      v2.baseCount = plan.baseCount;
    }
    if (plan.summary !== undefined) {
      v2.summary = plan.summary;
    }
    return v2;
  }

  const isRetrofit = plan.planMode === 'retrofit';
  const existingSiteIds = isRetrofit ? normalizeSiteIdList(plan.selectedRetrofitIds) : [];
  const baseOverrides: Record<
    string,
    { stoCount?: number; manualPlanetId?: string; edit?: unknown }
  > = {};
  const ensureBase = (key: string) => {
    baseOverrides[key] ??= {};
    return baseOverrides[key];
  };

  if (isPlainRecord(plan.stoOverrides)) {
    for (const [key, value] of Object.entries(plan.stoOverrides)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        ensureBase(key).stoCount = Math.floor(value);
      }
    }
  }
  if (isPlainRecord(plan.manualPlanets)) {
    for (const [key, value] of Object.entries(plan.manualPlanets)) {
      if (typeof value === 'string' && value.trim().length > 0) {
        ensureBase(key).manualPlanetId = value.trim();
      }
    }
  }
  if (isPlainRecord(plan.baseEdits)) {
    for (const [key, value] of Object.entries(plan.baseEdits)) {
      if (isPlainRecord(value)) {
        const cloned = JSON.parse(JSON.stringify(value));
        if (isPlainRecord(cloned) && Object.keys(cloned).length > 0) {
          ensureBase(key).edit = cloned;
        }
      }
    }
  }

  const migrated: Record<string, unknown> = {
    version: 2,
    id: plan.id,
    name: plan.name,
    savedAt: plan.savedAt,
    targets: Array.isArray(plan.targets) ? plan.targets : [],
    config: normalizeConfig(plan),
    existingSiteIds,
    allowNewBases: !isRetrofit,
    allowExpandExisting: false,
    nodeOverrides: normalizeNodeOverrides(plan.overrides),
    baseOverrides,
  };
  if (typeof plan.selectedRouteId === 'string' && plan.selectedRouteId) {
    migrated.selectedRouteId = plan.selectedRouteId;
  }
  if (plan.baseCount !== undefined) {
    migrated.baseCount = plan.baseCount;
  }
  if (plan.summary !== undefined) {
    migrated.summary = plan.summary;
  }
  return migrated;
}

// 新的迁移应添加到列表顶部。
// 日期仅供参考，不影响迁移顺序。
const migrations: MigrationEntry[] = [
  [
    '29.12.2026 Upgrade chainPlans to v2 unified model',
    userData => {
      if (!Array.isArray(userData.chainPlans)) {
        return;
      }
      userData.chainPlans = userData.chainPlans.map(migrateChainPlanToV2);
    },
  ],
  [
    '28.12.2026 Add chainPlans',
    userData => {
      userData.chainPlans ??= [];
    },
  ],
  [
    '20.12.2026 Persist hidden left sidebar',
    userData => {
      const settings = userData.settings;
      if (settings === undefined || settings === null) {
        return;
      }
      settings.hideLeftSidebar ??= false;
    },
  ],
  [
    '17.12.2026 Add tile gap setting',
    userData => {
      const settings = userData.settings;
      if (settings === undefined || settings === null) {
        return;
      }
      settings.themeTileGap ??= 'default';
    },
  ],
  [
    '16.12.2026 Add cloud sync settings',
    userData => {
      const settings = userData.settings;
      if (settings === undefined || settings === null) {
        return;
      }
      const current = settings.cloudSync;
      const s3 = current?.s3;
      settings.cloudSync = {
        provider: current?.provider === 'S3' ? 'S3' : 'ORG',
        s3: {
          endpoint: typeof s3?.endpoint === 'string' ? s3.endpoint : '',
          region: typeof s3?.region === 'string' && s3.region.length > 0 ? s3.region : 'auto',
          bucket: typeof s3?.bucket === 'string' ? s3.bucket : '',
          objectKey:
            typeof s3?.objectKey === 'string' && s3.objectKey.length > 0
              ? s3.objectKey
              : 'refined-prun/user-data.json.gz',
          forcePathStyle: typeof s3?.forcePathStyle === 'boolean' ? s3.forcePathStyle : true,
          accessKeyId: typeof s3?.accessKeyId === 'string' ? s3.accessKeyId : '',
          secretAccessKey: typeof s3?.secretAccessKey === 'string' ? s3.secretAccessKey : '',
        },
      };
    },
  ],
  [
    '15.12.2026 Add MCP bridge settings',
    userData => {
      const settings = userData.settings;
      if (settings === undefined || settings === null) {
        return;
      }
      if (settings.mcp === undefined || settings.mcp === null || typeof settings.mcp !== 'object') {
        settings.mcp = {
          enabled: false,
          allowWrite: false,
          port: 24785,
          token: generateMcpTokenHex(),
        };
        return;
      }
      settings.mcp.enabled ??= false;
      settings.mcp.allowWrite ??= false;
      if (
        typeof settings.mcp.port !== 'number' ||
        !Number.isInteger(settings.mcp.port) ||
        settings.mcp.port < 1024 ||
        settings.mcp.port > 65535
      ) {
        settings.mcp.port = 24785;
      }
      if (typeof settings.mcp.token !== 'string' || settings.mcp.token.length === 0) {
        settings.mcp.token = generateMcpTokenHex();
      }
    },
  ],
  [
    '14.12.2026 Replace theme image filter toggle with icon color mode',
    userData => {
      // 旧开关只有「是否叠滤镜」两态，新设置是「彩色 / 纯色」两种都叠滤镜的呈现
      // 方式；旧的关闭状态无法推断成纯色，统一归入默认的彩色模式。
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      settings.themeIconStyle ??= 'color';
      delete settings.themeImageFilter;
    },
  ],
  [
    '13.12.2026 Add theme image filter setting',
    userData => {
      // 存量数据没有该字段，默认开启：自定义主题下图片叠加主题滤镜。
      const settings = userData.settings;
      if (settings === undefined || settings === null) {
        return;
      }
      settings.themeImageFilter ??= true;
    },
  ],
  [
    '08.12.2026 Add opt-in startup user report setting',
    userData => {
      // 存量数据没有该字段，回填 false：启动在线上报改为显式 opt-in，
      // 未主动开启时不在启动阶段向外部服务器发送任何数据。
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      settings.reportUserOnStartup ??= false;
    },
  ],
  [
    '04.12.2026 Remove burn-command-column',
    userData => {
      removeFeature(userData, 'burn-command-column');
    },
  ],
  [
    '04.12.2026 Add balance history V3 container',
    userData => {
      // V3 只新增一个数组容器，V1/V2 老数据保持原样可读。
      userData.balanceHistory.v3 ??= [];
    },
  ],
  ['24.11.2026 Disable legacy FLEET route triggers', disableLegacyFleetRouteTriggers],
  [
    '14.11.2026 Split INV compact layout per base',
    userData => {
      // 紧凑排列从「一个全局开关」改为「按基地 / 船只各自记忆」。
      // 存量数据只有 settings.invCompact，保留它作为未记录 key 的回退默认值，
      // 所以升级后玩家看到的排列不变；这里只负责补上空的 map 容器。
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      settings.invCompactScopes ??= {};
    },
  ],
  [
    '11.11.2026 Add theme appearance settings',
    userData => {
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      settings.themeFontSize ??= 'large';
      settings.themeBorders ??= 'theme';
    },
  ],
  [
    '09.11.2026 Migrate desktop notifications to DNOT allowlist',
    userData => {
      const settings = userData.settings;
      if (!settings || Array.isArray(settings.desktopNotificationTypes)) {
        return;
      }
      // 存量用户：白名单 = 当时的全部类型 − 旧的「桌面通知屏蔽」项，
      // 保证升级后推送行为完全不突变；新装用户走 initialUserData 的常用组合。
      const muted = new Set<string>(
        Array.isArray(settings.mutedDesktopNotifications) ? settings.mutedDesktopNotifications : [],
      );
      settings.desktopNotificationTypes = DESKTOP_NOTIFICATION_TYPES_20261109.filter(
        type => !muted.has(type),
      );
    },
  ],
  [
    '08.11.2026 Add BLU hidden blueprints settings',
    userData => {
      // 存量数据没有这两个字段：默认不隐藏任何蓝图、不显示隐藏项，
      // 保证升级后清单仍是完整的，只有玩家主动点眼睛才改变。
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      if (!Array.isArray(settings.hiddenBlueprints)) {
        settings.hiddenBlueprints = [];
      }
      settings.showHiddenBlueprints ??= false;
    },
  ],
  [
    '08.11.2026 Add BSN products auto-load toggle',
    userData => {
      // 存量数据没有该字段，回填关闭：自动搬库存属于有副作用的行为，
      // 绝不因为升级就默认替玩家执行。
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      if (!settings.autoLoadProducts || typeof settings.autoLoadProducts !== 'object') {
        settings.autoLoadProducts = { enabled: false };
      } else if (settings.autoLoadProducts.enabled === undefined) {
        settings.autoLoadProducts.enabled = false;
      }
    },
  ],
  [
    '08.11.2026 Remove mint theme',
    userData => {
      // 青蓝清爽主题已移除；存量设置回退到同为浅色的「浅色明亮」，避免主题失效。
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      if (settings.theme === 'mint') {
        settings.theme = 'light';
      }
    },
  ],
  [
    '08.11.2026 Add INV compact layout toggle',
    userData => {
      // 存量数据没有该字段，回填 false：默认保持游戏原版排列与图标大小。
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      settings.invCompact ??= false;
    },
  ],
  [
    '07.11.2026 Replace invert dark mode with interface themes',
    userData => {
      // 反色滤镜已移除，改为整套界面主题。清掉老字段，回填默认主题。
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      delete settings.darkMode;
      settings.theme ??= 'default';
    },
  ],
  [
    '06.11.2026 Add repair board settings',
    userData => {
      // 维修到期看板（XIT REPD）的设置。存量用户没有这一段，回填默认值。
      const settings = userData.settings;
      if (!settings) {
        return;
      }
      settings.repairBoard ??= {
        useOptimal: true,
        targetDays: 90,
        dueSoonDays: 7,
        arrivalDays: 0,
        subtractStore: true,
      };
    },
  ],
  [
    '04.09.2026 Add screen variables',
    userData => {
      if (!userData.screenVariables || typeof userData.screenVariables !== 'object') {
        userData.screenVariables = {};
      }
    },
  ],
  [
    '28.08.2026 Triggers mode to AUTO',
    userData => {
      // 触发器模式统一改为 AUTO：手动执行通过列表「执行」按钮进行。
      const triggers: any[] = userData.triggers ?? [];
      for (const trigger of triggers) {
        if (trigger && typeof trigger === 'object') {
          trigger.mode = 'AUTO';
        }
      }
    },
  ],
  [
    '24.08.2026 Add base groups',
    userData => {
      if (!userData.baseGroups || typeof userData.baseGroups !== 'object') {
        userData.baseGroups = {};
      }
    },
  ],
  [
    '22.08.2026 Normalize FLEET dispatch base configs',
    userData => {
      const tileState: Record<string, any> = userData.tileState ?? {};
      for (const state of Object.values(tileState)) {
        const configs = state?.baseConfigs;
        if (configs === null || typeof configs !== 'object') {
          continue;
        }
        normalizeDispatchBaseConfigs(configs);
      }
    },
  ],
  [
    '22.08.2026 Add base products',
    userData => {
      if (!userData.baseProducts || typeof userData.baseProducts !== 'object') {
        userData.baseProducts = {};
      }
    },
  ],
  [
    '21.08.2026 Add automation triggers',
    userData => {
      if (!userData.settings.triggers) {
        userData.settings.triggers = { autoEnabled: false };
      }
      if (!userData.triggers) {
        userData.triggers = [];
      }
    },
  ],
  [
    '20.08.2026 Add nx auto-buy settings',
    userData => {
      if (!userData.settings.nx) {
        userData.settings.nx = { enabled: false, targets: {} };
      }
    },
  ],
  [
    '19.08.2026 Add refuel settings',
    userData => {
      if (!userData.settings.refuel) {
        userData.settings.refuel = { enabled: false };
      }
    },
  ],
  [
    '15.08.2026 Add base aliases',
    userData => {
      if (!userData.baseAliases || typeof userData.baseAliases !== 'object') {
        userData.baseAliases = {};
      }
    },
  ],
  [
    '29.07.2026 Rebind 琉璃 sidebar entry to XIT ORG',
    userData => {
      const sidebar: [string, string][] = userData.settings.sidebar;
      const idx = sidebar.findIndex(([, cmd]: [string, string]) => cmd === 'XIT FACTION');
      if (idx >= 0) {
        sidebar[idx][1] = 'XIT ORG';
      }
    },
  ],
  [
    '15.07.2026 Convert dark mode to invert mode',
    () => {
      // 反色模式已移除，历史迁移保留占位以维持检查点顺序。
    },
  ],
  [
    '15.07.2026 Add dark mode settings',
    () => {
      // 反色模式已移除，历史迁移保留占位以维持检查点顺序。
    },
  ],
  [
    '08.07.2026 Migrate to per-provider API configs',
    userData => {
      const translation = userData.settings.translation;
      if (!translation) {
        return;
      }
      if (!translation.providerConfigs) {
        translation.providerConfigs = {};
      }
      const providerIds: UserData.TranslationProviderId[] = [
        'MICROSOFT',
        'GOOGLE',
        'DEEP',
        'HUGGINGFACE',
        'CUSTOM',
        'DEEPSEEK',
        'MINIMAX',
        'ZHIPU',
        'QWEN',
        'MOONSHOT',
        'ERNIE',
        'HUNYUAN',
        'LINGYI',
        'STEPFUN',
        'OPENAI_LLM',
        'ANTHROPIC',
        'GEMINI',
      ];
      for (const providerId of providerIds) {
        if (!translation.providerConfigs[providerId]) {
          translation.providerConfigs[providerId] = {
            apiKey: translation.apiKey ?? '',
            apiUrl: translation.apiUrl ?? '',
            apiModel: translation.apiModel ?? '',
          };
        }
      }
      delete translation.apiKey;
      delete translation.apiUrl;
      delete translation.apiModel;
    },
  ],
  [
    '07.07.2026 Add translation settings',
    userData => {
      if (!userData.settings.translation) {
        userData.settings.translation = {
          enabled: true,
          provider: 'MICROSOFT',
          targetLanguage: 'zh',
          inputTargetLanguage: 'zh',
          apiKey: '',
          apiUrl: '',
          apiModel: '',
          apiPreset: 'AZURE_GLOBAL',
          apiRegion: '',
          showOriginal: false,
        };
      } else {
        userData.settings.translation.showOriginal ??= false;
        userData.settings.translation.inputTargetLanguage ??=
          userData.settings.translation.targetLanguage ?? 'zh';
        userData.settings.translation.apiPreset ??= 'AZURE_GLOBAL';
        userData.settings.translation.apiRegion ??= '';
        userData.settings.translation.apiUrl ??= '';
        userData.settings.translation.apiModel ??= '';
        userData.settings.translation.translatedColor ??= '#28a745';
      }
    },
  ],
  [
    '03.04.2026 Rename default cart name',
    userData => {
      if (!userData.cart) {
        return;
      }

      if (!userData.cart.name || userData.cart.name === '购物车') {
        userData.cart.name = 'Shopping Cart';
      }
    },
  ],
  [
    '03.04.2026 Add shopping cart',
    userData => {
      if (!userData.cart) {
        userData.cart = {
          name: '购物车',
          exchange: '',
          items: [],
        };
      } else {
        userData.cart.name ??= '购物车';
        userData.cart.exchange ??= '';
        userData.cart.items ??= [];
      }

      const sidebar: [string, string][] = userData.settings.sidebar;
      if (!sidebar.some(([, cmd]: [string, string]) => cmd === 'XIT CART')) {
        const factionIdx = sidebar.findIndex(([, cmd]: [string, string]) => cmd === 'XIT FACTION');
        const targetIdx = factionIdx >= 0 ? factionIdx + 1 : sidebar.length;
        sidebar.splice(targetIdx, 0, ['购物车', 'XIT CART']);
      }
    },
  ],
  [
    '03.04.2026 Remove ship refuel actions',
    userData => {
      for (const pkg of userData.actionPackages ?? []) {
        pkg.actions = (pkg.actions ?? []).filter(
          (action: { type?: string }) => action.type !== 'Refuel',
        );
      }
    },
  ],
  [
    '25.03.2026 Rename BURN to 消耗',
    userData => {
      const sidebar: [string, string][] = userData.settings.sidebar;
      const idx = sidebar.findIndex(([, cmd]: [string, string]) => cmd === 'XIT BURN');
      if (idx >= 0) {
        sidebar[idx][0] = '消耗';
      }
    },
  ],
  [
    '21.03.2026 Translate sidebar entries',
    userData => {
      const sidebar: [string, string][] = userData.settings.sidebar;
      const setIdx = sidebar.findIndex(([, cmd]: [string, string]) => cmd === 'XIT SET');
      if (setIdx >= 0) {
        sidebar[setIdx][0] = '设置';
      }

      const helpIdx = sidebar.findIndex(([, cmd]: [string, string]) => cmd === 'XIT HELP');
      if (helpIdx >= 0) {
        sidebar[helpIdx][0] = '帮助';
      }

      const facIdx = sidebar.findIndex(([, cmd]: [string, string]) => cmd === 'XIT FACTION');
      if (facIdx >= 0) {
        sidebar[facIdx][0] = '琉璃';
      }
    },
  ],
  [
    '21.03.2026 Replace JH with 计划 and add 组织 sidebar entry',
    userData => {
      const sidebar: [string, string][] = userData.settings.sidebar;
      const jhIdx = sidebar.findIndex(([, cmd]: [string, string]) => cmd === 'XIT JH');
      if (jhIdx >= 0) {
        sidebar[jhIdx][0] = '计划';
      }
      if (!sidebar.some(([, cmd]: [string, string]) => cmd === 'XIT FACTION')) {
        const targetIdx = jhIdx >= 0 ? jhIdx + 1 : sidebar.length;
        sidebar.splice(targetIdx, 0, ['琉璃', 'XIT ORG']);
      }
    },
  ],
  [
    '18.03.2026 Add mutedDesktopNotifications',
    userData => {
      if (!userData.settings.mutedDesktopNotifications) {
        userData.settings.mutedDesktopNotifications = [];
      }
    },
  ],
  [
    '17.03.2026 Add lastAutoProductionDate',
    userData => {
      userData.lastAutoProductionDate = undefined;
    },
  ],
  [
    '17.03.2026 Add supabaseAuth',
    userData => {
      userData.supabaseAuth = undefined;
    },
  ],
  [
    '16.03.2026 Add JH sidebar entry',
    userData => {
      const sidebar: [string, string][] = userData.settings.sidebar;
      if (!sidebar.some(([, cmd]: [string, string]) => cmd === 'XIT JH')) {
        const helpIdx = sidebar.findIndex(([, cmd]: [string, string]) => cmd === 'XIT HELP');
        sidebar.splice(helpIdx >= 0 ? helpIdx + 1 : sidebar.length, 0, ['计划', 'XIT JH']);
      }
    },
  ],
  [
    '15.03.2026 Add factionCache',
    userData => {
      userData.factionCache = undefined;
    },
  ],
  [
    '15.03.2026 Add factionToken',
    userData => {
      userData.factionToken = undefined;
    },
  ],
  ['10.03.2026 Checkpoint'],
  [
    '10.03.2026 Remove funny-rations',
    userData => {
      removeFeature(userData, 'funny-rations');
    },
  ],
  [
    '24.01.2026 Remove cxpc-default-1y',
    userData => {
      removeFeature(userData, 'cxpc-default-1y');
    },
  ],
  [
    '02.02.2026 Add full equity mode',
    userData => {
      userData.fullEquityMode = true;
    },
  ],
  [
    '25.12.2025 Rename features',
    userData => {
      renameFeature(userData, 'custom-item-sorting', 'inv-custom-item-sorting');
      renameFeature(userData, 'item-markers', 'inv-item-markers');
      renameFeature(userData, 'show-space-remaining', 'inv-show-space-remaining');
    },
  ],
  [
    '25.12.2025 Add audio volume',
    userData => {
      userData.settings.audioVolume = 0.4;
    },
  ],
];

function removeFeature(userData: any, feature: string) {
  removeArrayElement(userData.settings.disabled, feature);
}

function renameFeature(userData: any, oldName: string, newName: string) {
  const disabled = userData.settings.disabled;
  const index = disabled.indexOf(oldName);
  if (index !== -1) {
    disabled[index] = newName;
  }
}

export function migrateUserData(userData: any) {
  // 迁移按从新到旧排序，但我们需要按顺序执行。
  const orderedMigrations = migrations.slice().reverse();
  if (userData.version !== undefined) {
    migrateVersionedUserData(userData);
    delete userData.version;
    // 版本迁移后，应运行所有命名迁移。
    // 将迁移列表设为空数组会触发此操作。
    userData.migrations = [];
  }
  if (userData.migrations === undefined) {
    // 初始用户数据已经迁移过，因此只需将所有迁移添加到列表。
    userData.migrations = compactIds(
      orderedMigrations,
      orderedMigrations.map(x => x[0]),
    );
    return userData;
  }

  const performed = new Set<string>(userData.migrations);
  for (let i = orderedMigrations.length - 1; i >= 0; i--) {
    const entry = orderedMigrations[i];
    if (isCheckpoint(entry) && performed.has(entry[0])) {
      for (let j = 0; j < i; j++) {
        performed.add(orderedMigrations[j][0]);
      }
      break;
    }
  }

  for (const entry of orderedMigrations) {
    const id = entry[0];
    if (performed.has(id)) {
      continue;
    }
    if (!isCheckpoint(entry)) {
      entry[1](userData);
    }
    performed.add(id);
    userData.migrations.push(id);
  }

  userData.migrations = compactIds(orderedMigrations, userData.migrations);
  return userData;
}

function compactIds(orderedEntries: MigrationEntry[], appliedIds: string[]): string[] {
  const applied = new Set(appliedIds);

  // 查找所有前置条目均已应用的最新检查点。
  // 已应用的旧检查点表示其之前的所有内容都已隐式应用。
  let latestCheckpointIndex = -1;
  for (let i = orderedEntries.length - 1; i >= 0; i--) {
    const entry = orderedEntries[i];
    if (!isCheckpoint(entry) || !applied.has(entry[0])) {
      continue;
    }
    let complete = true;
    for (let j = i - 1; j >= 0; j--) {
      if (isCheckpoint(orderedEntries[j]) && applied.has(orderedEntries[j][0])) {
        break;
      }
      if (!applied.has(orderedEntries[j][0])) {
        complete = false;
        break;
      }
    }
    if (complete) {
      latestCheckpointIndex = i;
      break;
    }
  }

  if (latestCheckpointIndex === -1) {
    return appliedIds;
  }

  const removable = new Set<string>();
  for (let i = 0; i < latestCheckpointIndex; i++) {
    removable.add(orderedEntries[i][0]);
  }

  const checkpointId = orderedEntries[latestCheckpointIndex][0];
  const result: string[] = [checkpointId];
  for (const id of appliedIds) {
    if (!removable.has(id) && id !== checkpointId) {
      result.push(id);
    }
  }
  return result;
}
