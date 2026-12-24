import { Logger } from '@src/features/XIT/ACT/runner/logger';

export interface ActionPackageConfig {
  globalOptions?: { skipMissingMaterials?: boolean };
  materialGroups: Record<string, unknown>;
  actions: Record<string, unknown>;
}

export interface ActionStep {
  type: string;
  /** 并行组标识：自动模式下同一组的连续步骤并发执行（如多窗口并发购买）。 */
  parallelGroup?: string;
}

export interface ActionRunnerContext<T> {
  data: T;
  log: Logger;
}

export interface MaterialGroupGenerateContext<
  TConfig,
> extends ActionRunnerContext<UserData.MaterialGroupData> {
  config: TConfig;
  globalOptions: { skipMissingMaterials?: boolean };
  setStatus: (status: string) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AssertFn = (condition: any, message: string) => asserts condition;

export type OrderBookLookup = (cxTicker: string) => PrunApi.CXBroker | undefined;

export interface ActionStepGenerateContext<
  TConfig,
> extends ActionRunnerContext<UserData.ActionData> {
  config: TConfig;
  /** 全部动作的执行配置（按动作名索引），用于读取其它动作的配置（如转移动作配置的飞船目的地）。 */
  actionsConfig: Record<string, unknown>;
  /** 整个操作包，用于查找同包内其它动作的定义（如 OPEN SFC 需要读取源转移动作的预填目的地）。 */
  pkg: UserData.ActionPackageData;
  globalOptions: { skipMissingMaterials?: boolean };
  fail: (message?: string) => void;
  assert: AssertFn;
  getMaterialGroup: (name: string | undefined) => Promise<Record<string, number> | undefined>;
  emitStep: (step: ActionStep) => void;
  /** 可选：读取本次预加载拉回的实时订单簿，避免外部 context 下回退到过期 cxobStore。 */
  getOrderBook?: OrderBookLookup;
  state: {
    WAR: {
      [exchange: string]: {
        [mat: string]: number;
      };
    };
  };
}

export interface ActionStepExecuteContext<T> extends ActionRunnerContext<T> {
  setStatus: (status: string) => void;
  waitAct: (status?: string) => Promise<void>;
  waitActionFeedback: (tile: PrunTile) => Promise<void>;
  cacheDescription: (text?: string) => void;
  complete: () => void;
  skip: () => void;
  fail: (message?: string) => void;
  assert: AssertFn;
  requestTile: (command: string, silent?: boolean) => Promise<PrunTile | undefined>;
  /** 步骤是否已被取消或失败停止（用于长步骤的清理与提前退出）。 */
  isCancelled: () => boolean;
}

export const configurableValue = 'Configure on Execution';
