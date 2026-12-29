import { deepFreeze } from '@src/utils/deep-freeze';
import { DEFAULT_DESKTOP_NOTIFICATION_TYPES } from '@src/infrastructure/prun-api/data/notification-catalog';

export const initialUserData = deepFreeze({
  firstLoad: Date.now(),
  tileState: {} as Record<string, UserData.TileState | undefined>,
  settings: {
    mode: undefined as 'BASIC' | 'FULL' | undefined,
    disabled: [] as string[],
    // XIT SET 功能页上次停留的分组标签（'all' 或 FeatureGroupId）。
    featureGroup: 'all' as string,
    // 是否隐藏游戏左侧栏；由账号菜单按钮写入，刷新后保持。
    hideLeftSidebar: false,
    time: 'DEFAULT' as UserData.TimeFormat,
    defaultChartType: 'SMOOTH' as UserData.ExchangeChartType,
    currency: {
      preset: 'DEFAULT' as UserData.CurrencyPreset,
      custom: '$',
      position: 'BEFORE' as UserData.CurrencyPosition,
      spacing: 'NO_SPACE' as UserData.CurrencySpacing,
    },
    financial: {
      mmMaterials: 'IDC,EDC',
      ignoredMaterials: 'HEX,JUI',
    },
    pricing: {
      exchange: 'UNIVERSE',
      method: 'DEFAULT' as UserData.PricingMethod,
      materialPriceTooltips: false,
    },
    // 生成操作包 / 定价等交易所列表里是否显示冷门交易所 CI2（Arclight）与 NC2（Hubur）。
    // 默认隐藏；老数据没有该字段时按 false 处理（见 core/exchange-options.ts）。
    showRareExchanges: false,
    // INV 右键增强：右键物料弹出菜单（发送到合同草案 / XIT SELL）。
    // 默认关闭——它会接管右键，属于明显改变操作习惯的功能，让玩家自己在
    // XIT SET → 游戏设置里打开。
    invContextMenu: false,
    burn: {
      red: 3,
      yellow: 7,
      resupply: 16,
      planetResupply: {} as Record<string, number>,
    },
    repair: {
      threshold: 60,
      offset: 10,
      planetOverrides: {} as Record<string, { threshold?: number; offset?: number }>,
    },
    repairBoard: {
      useOptimal: true,
      targetDays: 90,
      dueSoonDays: 7,
      arrivalDays: 0,
      subtractStore: true,
    },
    repairPlan: {} as Record<string, string[]>,
    // 上次在 XIT REPD 查看的基地（siteId）。维修方案要跨窗口、跨设备，所以放账号设置
    // 而不是磁贴状态：磁贴状态在关掉磁贴时会被游戏一并删掉。
    repairSite: undefined as string | undefined,
    sidebar: [
      ['基地', 'BS'],
      ['总部', 'XIT HQUC'],
      ['合同', 'XIT CONTS'],
      ['通讯', 'COM'],
      ['集团', 'CORP'],
      ['交易所', 'CXL'],
      ['财务', 'XIT FIN'],
      ['舰队', 'FLT'],
      ['库存', 'INV'],
      ['星图', 'MU'],
      ['生产线', 'PROD'],
      ['排行', 'LEAD'],
      ['指令集', 'CMDS'],
      ['脚本', 'XIT ACT'],
      ['消耗', 'XIT BURN'],
      ['维护', 'XIT REP'],
      ['设置', 'XIT SET'],
      ['帮助', 'XIT HELP'],
      ['计划', 'XIT JH'],
      ['琉璃', 'XIT ORG'],
      ['购物车', 'XIT CART'],
    ] as [string, string][],
    refuel: {
      enabled: false,
    },
    // BSN 产物自动装船：默认关闭。开启后基地有船停靠时会静默搬走产物，
    // 属于会改变库存的自动化，必须用户显式打开。
    autoLoadProducts: {
      enabled: false,
    },
    triggers: {
      autoEnabled: false,
    },
    nx: {
      enabled: false,
      targets: {} as Record<string, { sf: number; ff: number }>,
    },
    buffers: [] as [string, number, number][],
    audioVolume: 0.4,
    // 已废弃：旧版「桌面通知屏蔽」黑名单，仅保留供迁移读取，运行时不再使用。
    mutedDesktopNotifications: [] as string[],
    // 白名单：只有在 XIT DNOT 中勾选的通知类型才会推送到浏览器桌面通知。
    desktopNotificationTypes: [...DEFAULT_DESKTOP_NOTIFICATION_TYPES] as string[],
    translation: {
      enabled: true,
      provider: 'MICROSOFT',
      targetLanguage: 'zh',
      inputTargetLanguage: 'zh',
      providerConfigs: {} as Record<
        UserData.TranslationProviderId,
        UserData.TranslationProviderConfig
      >,
      apiPreset: 'AZURE_GLOBAL',
      apiRegion: '',
      translatedColor: '#28a745',
      showOriginal: false,
    } as UserData.TranslationSettings,
    theme: 'default' as UserData.ThemeId,
    themeFontSize: 'large' as 'standard' | 'large',
    themeBorders: 'theme' as 'theme' | 'on' | 'off',
    // 自定义主题下物料 / 建筑图标的配色：彩色保留分类色相并叠主题滤镜，
    // 纯色把图标压成主题的单一实色；页面图片两种模式都叠主题滤镜。
    themeIconStyle: 'color' as 'color' | 'solid',
    // 停靠窗口间距：default 保持游戏原生（margin 6px / 窗间 12px），
    // compact 紧凑（margin 2px / 窗间 4px），tight 极窄（margin 1px / 窗间 2px）。
    themeTileGap: 'default' as 'default' | 'compact' | 'tight',
    // INV / SHPI 紧凑排列开关：默认原版，点击窗口右上按钮才开启，刷新后保持。
    // INV / SHPI 紧凑排列的默认值：只作为「没有单独设置过的基地 / 船只」的回退值
    // （详见下面的 invCompactScopes）。默认原版排列。
    invCompact: false,
    // INV / SHPI 紧凑排列的按基地 / 船只状态：key 为 `INV:<基地 naturalId>` /
    // `SHPI:<船注册码>`（直接取磁贴的 command + parameter）。同一个基地在独立窗口与
    // XIT FB 面板里的磁贴共享同一状态，不同基地互不影响；未记录的 key 回落到
    // 上面的 invCompact，存量用户升级后排列保持不变。
    invCompactScopes: {} as Record<string, boolean>,
    // BLU：被隐藏的造船蓝图（存蓝图 naturalId，取不到时存 id）与
    // 「是否显示隐藏蓝图」开关。显隐固定持久化，只有手动点按钮才改变。
    hiddenBlueprints: [] as string[],
    showHiddenBlueprints: false,
    // XIT NEWS 上次已自动弹出或已确认的扩展版本号，确保同一版本只主动弹出一次。
    lastSeenNewsVersion: undefined as string | undefined,
    // 启动时向组织看板服务器（prun.kilmer.cn）上报当前登录用户名与公司代码（用于在线统计）。
    // 默认关闭（opt-in），仅用户显式启用后才在扩展启动时发送。
    reportUserOnStartup: false,
    // 本地 MCP 桥接设置（默认关闭；写操作默认关闭）。
    mcp: {
      enabled: false,
      allowWrite: false,
      port: 24785,
      token: '',
    } as UserData.McpSettings,
    // 手动云端配置同步设置（支持琉璃云 D1 与自定义 S3 兼容存储）。
    // S3 secretAccessKey 经 rp-secret-keys 加密通道独立存储，不会写入明文备份或上传云端。
    cloudSync: {
      provider: 'ORG' as UserData.CloudSyncProviderId,
      s3: {
        endpoint: '',
        region: 'auto',
        bucket: '',
        objectKey: 'refined-prun/user-data.json.gz',
        forcePathStyle: true,
        accessKeyId: '',
        secretAccessKey: '',
      },
    } as UserData.CloudSyncSettings,
  },
  sorting: {} as Record<string, UserData.StoreSortingData>,
  balanceHistory: {
    v1: [],
    v2: [],
    v3: [],
  } as UserData.BalanceHistory,
  fullEquityMode: true,
  notes: [] as UserData.Note[],
  actionPackages: [] as UserData.ActionPackageData[],
  triggers: [] as UserData.TriggerData[],
  basePlans: [] as UserData.BasePlan[],
  chainPlans: [] as UserData.ChainPlan[],
  systemMessages: [] as UserData.SystemMessages[],
  todo: [] as UserData.TaskList[],
  cart: {
    name: '购物车',
    exchange: '',
    items: [] as UserData.CartItem[],
  },
  baseAliases: {} as UserData.BaseAliases,
  baseProducts: {} as UserData.BaseProducts,
  baseGroups: {} as UserData.BaseGroups,
  tabs: {
    order: [] as string[],
    hidden: [] as string[],
    locked: [] as string[],
  },
  commandLists: [] as UserData.CommandList[],
  screenVariables: {} as Record<string, string>,

  // 在 user-data-migrations.ts 中使用
  migrations: undefined,
});

export const userData = reactive({} as typeof initialUserData);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyUserData(newData: any) {
  newData.balanceHistory.v1 = shallowReactive(newData.balanceHistory.v1);
  newData.balanceHistory.v2 = shallowReactive(newData.balanceHistory.v2);
  newData.balanceHistory.v3 = shallowReactive(newData.balanceHistory.v3 ?? []);
  newData.chainPlans ??= [];
  Object.assign(userData, newData);
}

export function applyInitialUserData() {
  applyUserData(structuredClone(initialUserData));
}

applyInitialUserData();

export function clearBalanceHistory() {
  userData.balanceHistory.v1.length = 0;
  userData.balanceHistory.v2.length = 0;
  userData.balanceHistory.v3.length = 0;
}
