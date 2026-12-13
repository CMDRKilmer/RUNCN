// 界面主题注册表 —— 主题元数据的唯一事实源。
//
// 约束：
//  1. 本文件必须保持「纯数据、零依赖」。refined-prun-startup.ts 会在页面脚本
//     启动早期（React 首次绘制之前）引用它，此时 store / 主题引擎 / DOM 都还
//     没就绪，任何 import 副作用都会破坏首屏。
//  2. 新增主题只需在这里加一行 + 按 mode 提供一份色板；id / 说明 / ThemeId /
//     设置页卡片 / 引擎可识别集合 / 首屏防闪 / 图表取色 / 深色标记全部自动跟随。
//  3. 历史数据迁移（user-data-migrations.ts）里的主题 id 必须硬编码，禁止引用
//     本文件：迁移描述的是「当时的数据」，不能随注册表一起变化。
//  4. 任何主题逻辑的改动，都必须同步检查：原样主题（default）不受影响、
//     自定义主题的取色全部走 var(--rp-skin-*)、图表有回退色板。

/** 主题的实现模式，决定引擎走哪条路径。 */
export type ThemeMode = 'native' | 'token';

export interface ThemeDefinition {
  /** userData.settings.theme 的值，同时也是 html[data-rp-theme] 的值。 */
  id: string;
  /** XIT SET THEME 卡片标题。 */
  label: string;
  /** XIT SET THEME 卡片说明。 */
  desc: string;
  /**
   * native：游戏原生外观。不注入覆盖表、不写 data-rp-theme。全表只能有一个。
   * token：色板写在 src/features/basic/themes/<id>.css 的精确块
   *        html[data-rp-theme='<id>'] 里（构建时合并进 dist/refined-prun.css），
   *        --rp-cc-* 是唯一颜色字面量来源；引擎从 token 组装 Skin，并复用
   *        buildComponentCss(<id>) 生成组件类型 → token 的映射骨架。
   *        token 模式自动获得：首屏防闪标记、图表 token 取色。
   */
  mode: ThemeMode;
  /**
   * 深色底。引擎与首屏据此写 html[data-rp-dark]，CSS 里共享的「染深」覆盖
   * （顶栏 / 状态栏 / 提醒 / 表格单元格…）与选中态反色字都只认这个属性。
   * 新增深色主题只需在这里标 true，不必再去补 CSS 的 id 白名单。
   */
  dark?: boolean;
}

export const THEMES = [
  {
    id: 'default',
    label: '原样',
    desc: '游戏原生深色界面 + 橙金强调色，等于不启用主题。',
    mode: 'native',
  },
  {
    id: 'light',
    label: '浅色明亮',
    desc: '浅底深字、低饱和：窗口、表格、按钮、输入框统一重配色，彩色收敛为石板蓝；保留物料与建筑图标原色及黄红异常标记，图片与涨跌含义不变。',
    mode: 'token',
  },
  {
    id: 'paper',
    label: '暖米纸',
    desc: '参考暖色纸张界面：淡米白底、近白卡片、卡其细边框，赭金强调搭配小面积墨绿与暗红；低饱和暖调，黄红异常标记照旧保留。',
    mode: 'token',
  },
  {
    id: 'parchment',
    label: '羊皮纸',
    desc: '复古羊皮卷轴质感：做旧浅黄褐画布、温润羊皮纸面卡片与微暗角底纹，铁胆深褐墨水正文配鞣革棕与古铜强调；八类功能色收敛为复古矿石与植物颜料色带，正文、焦点态与禁用态经 WCAG 对比度校验。',
    mode: 'token',
  },
  {
    id: 'newsprint',
    label: '旧报纸',
    desc: '复古铅印旧报纸风格：灰调泛黄新闻纸画布 + 素纸卡片与轻暗角底纹，炭黑油墨正文配深铅灰主强调与报刊暗红危险提示；八类功能色收敛为低饱和印刷油墨色带，正文、焦点态与禁用态经 WCAG 对比度校验。',
    mode: 'token',
  },
  {
    id: 'ceramic-colorful',
    label: '陶瓷白多彩',
    desc: '暖陶瓷白底 + 近白卡片，8 个低饱和色相只用于分类标签、图表、图标、装饰线与状态提示；按钮/表单/表格按组件类型统一，正文、焦点态与禁用态经 WCAG 对比度校验。',
    mode: 'token',
  },
  {
    id: 'claude',
    label: 'Claude 暖陶',
    desc: '仿 Claude 配色：暖米白画布 + 象牙白卡片，陶土橘作为唯一主强调色贯穿选中态/主按钮/窗口描边；八类功能彩色收敛为低饱和大地色系，正文、焦点态与禁用态经 WCAG 对比度校验，黄红异常标记照旧保留。',
    mode: 'token',
  },
  {
    id: 'matcha',
    label: '青瓷茶韵',
    desc: '宋瓷天青与抹茶素宣底色：清润浅绿画布 + 素白卡片，竹青墨绿作主强调色，长时间盯盘护眼不刺眼；八类功能色收敛为清润矿石与茶染低饱和色带，正文、焦点态与禁用态经 WCAG 对比度校验。',
    mode: 'token',
  },
  {
    id: 'blueprint',
    label: '工业蓝图',
    desc: '冷峻青白制图纸底 + 工程钴蓝主强调，锐利清晰、信息层次分明，契合太空基建与物流规划；八类功能色收敛为清晰制图色带，正文、焦点态与禁用态经 WCAG 对比度校验。',
    mode: 'token',
  },
  {
    id: 'sakura-ink',
    label: '浅绯素笺',
    desc: '低饱和浅绯和纸画布 + 深墨灰正文，绛梅深绯作主强调色，柔和克制不甜腻；八类功能色收敛为淡雅和风低饱和色带，正文、焦点态与禁用态经 WCAG 对比度校验。',
    mode: 'token',
  },
  {
    id: 'nebula',
    label: '星海霓虹',
    desc: '参考深空星海科幻界面：近黑深蓝底 + 半透明玻璃面板，青蓝霓虹（#35c4e8）作为唯一主强调色贯穿选中态/主按钮/边框发光；金/绿/红/紫/青绿/玫红/蓝/黄八类功能彩色各司其职、同类同色，信息编码不刺眼。',
    mode: 'token',
    dark: true,
  },
  {
    id: 'starforge',
    label: '星铸工业',
    desc: '参考深空工业控制台：近黑深蓝底 + 深钢板面板，橙金（#f4ac69）作为唯一主强调色贯穿标题、主按钮、选中态与焦点环；青绿/蓝/紫/黄绿/橙红/玫红等八类功能彩色只用于分类与状态色块，同类同色。',
    mode: 'token',
    dark: true,
  },
  {
    id: 'htb',
    label: 'HTB 终端',
    desc: '参考 Hack The Box 深色界面：近黑蓝底 + 深蓝灰面板，石板蓝次级文字；酸橙绿只分两档——主按钮等动作目标保留品牌原色，到处重复的指示线/焦点环/选中块用降亮变体免得刺眼。青/青绿/琥珀/蓝/紫/梅红/玫红八类功能彩色只用于分类与状态色块，同类同色，正文、控件边界与禁用态经 WCAG 对比度校验。',
    mode: 'token',
    dark: true,
  },
  {
    id: 'amber-crt',
    label: '琥珀终端',
    desc: '经典太空货船 CRT 控制台：深棕黑画布 + 暖米色正文，荧光琥珀作主强调贯穿主按钮、选中态与焦点环；八类功能色为复古显像管低眩光亮彩，正文、控件边界与禁用态经 WCAG 对比度校验。',
    mode: 'token',
    dark: true,
  },
  {
    id: 'forest-ops',
    label: '幽林指挥台',
    desc: '低蓝光夜间指挥台：深松绿暗底 + 柔和薄荷灰正文，翡翠青作主强调色，长时间运行低疲劳护眼；八类功能色同类同色、低眩光，正文、控件边界与禁用态经 WCAG 对比度校验。',
    mode: 'token',
    dark: true,
  },
  {
    id: 'obsidian-gold',
    label: '黑曜鎏金',
    desc: '高对比金融交易终端：纯中性黑曜炭底无蓝偏 + 象牙白正文，香槟鎏金作主强调贯穿主按钮与焦点环；八类功能色克制区分，正文、控件边界与禁用态经 WCAG 对比度校验。',
    mode: 'token',
    dark: true,
  },
] as const satisfies readonly ThemeDefinition[];

/** 设置项与 data-rp-theme 的合法取值，从注册表派生，不再手工维护。 */
export type ThemeId = (typeof THEMES)[number]['id'];

export const DEFAULT_THEME_ID: ThemeId = 'default';

/**
 * 当前 token 模式主题的默认 id。theme-ceramic.ts 的命名与它绑定。
 * 引擎判断一律用 usesTokenPalette()（基于 mode），禁止用这个常量做分支，
 * 否则新增第二个 token 主题时会被漏掉。
 */
export const CERAMIC_THEME_ID: ThemeId = 'ceramic-colorful';

/** 需要注入覆盖表的自定义主题（原样主题除外）。 */
export const CUSTOM_THEME_IDS: readonly ThemeId[] = THEMES.filter(t => t.mode !== 'native').map(
  t => t.id,
);
export const CUSTOM_THEME_ID_SET: ReadonlySet<string> = new Set<string>(CUSTOM_THEME_IDS);

export function themeById(id: string | undefined | null): ThemeDefinition | undefined {
  return THEMES.find(t => t.id === id);
}

/** 未知 / 未设置一律当原样主题，保证存量数据不会误触发覆盖表。 */
export function themeMode(id: string | undefined | null): ThemeMode {
  return themeById(id)?.mode ?? 'native';
}

export function isCustomTheme(id: string | undefined | null): boolean {
  return themeMode(id) !== 'native';
}

/** token 模式：色板在 CSS 里，需要首屏提前打标记、图表走 token 取色。 */
export function usesTokenPalette(id: string | undefined | null): boolean {
  return themeMode(id) === 'token';
}

/** 首屏防闪白名单：色板在 CSS 里的主题必须在 React 首次绘制前就位。 */
export const needsStartupMarker = usesTokenPalette;

/** 深色主题：决定 html[data-rp-dark] 与「实色块上的反色字」取深还是留白。 */
export function isDarkTheme(id: string | undefined | null): boolean {
  return themeById(id)?.dark === true;
}
