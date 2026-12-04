import type { InjectionKey } from 'vue';

/** 容器宽度档位：XS < 400，S 400–639，M 640–959，L ≥ 960（px，tile 内容区宽度）。 */
export type Tier = 'xs' | 's' | 'm' | 'l';

export function tierOf(width: number): Tier {
  if (width < 400) {
    return 'xs';
  }
  if (width < 640) {
    return 's';
  }
  if (width < 960) {
    return 'm';
  }
  return 'l';
}

export interface FinContext {
  /** 选中的会计期间号；没有会计数据时为 undefined。 */
  period: Ref<number | undefined>;
  /** 可选的期间号，按时间升序。 */
  available: Ref<number[]>;
  /** 命令第二段参数，例如 `XIT FIN TREND EQUITY` 的 `EQUITY`。 */
  subParameter: Ref<string | undefined>;
  /** tile 内容区宽度档位。 */
  tier: Ref<Tier>;
  /** 本窗口唯一的 DOM id 前缀；同时开多个财务窗口时各自生成一段。 */
  domIdPrefix: string;
  /** 由用户动作触发的重新请求。 */
  refresh(): void;
  /** 请求中。 */
  refreshing: Ref<boolean>;
}

export const finContextKey = Symbol() as InjectionKey<FinContext>;

/** 标签与内容区的 DOM id，供 `aria-controls` / `aria-labelledby` 关联。 */
export function finTabId(prefix: string, id: string) {
  return `${prefix}-tab-${id}`;
}

export function finPanelId(prefix: string, id: string) {
  return `${prefix}-panel-${id}`;
}

export function useTier() {
  return useFinContext().tier;
}

export function useFinContext() {
  const context = inject(finContextKey);
  if (context === undefined) {
    throw new Error('XIT FIN 子面板必须挂在外层财务窗口里');
  }
  return context;
}
