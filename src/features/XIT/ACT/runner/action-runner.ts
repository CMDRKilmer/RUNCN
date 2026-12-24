import { act } from '@src/features/XIT/ACT/act-registry';
import { C } from '@src/infrastructure/prun-ui/prun-css';
import { deepToRaw } from '@src/utils/deep-to-raw';
import { Logger, LogTag } from '@src/features/XIT/ACT/runner/logger';
import {
  TileAllocator,
  hideWindow,
  closeWindow,
} from '@src/features/XIT/ACT/runner/tile-allocator';
import { StepMachine } from '@src/features/XIT/ACT/runner/step-machine';
import { StepGenerator } from '@src/features/XIT/ACT/runner/step-generator';
import {
  ActionPackageConfig,
  ActionStep,
  OrderBookLookup,
} from '@src/features/XIT/ACT/shared-types';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { sleep } from '@src/utils/sleep';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { fixed0, fixed2 } from '@src/utils/format';
import { sortPreviewStepsByDeviation } from '@src/features/XIT/ACT/actions/cx-buy/utils';

interface ActionRunnerOptions {
  tile: PrunTile;
  log: Logger;
  onBufferSplit: () => void;
  shouldSplitBuffer?: boolean;
  onStart: () => void;
  onEnd: (success: boolean) => void;
  onStatusChanged: (status: string, keepReady?: boolean) => void;
  onActReady: () => void;
  isAutoAct: () => boolean;
}

export class ActionRunner {
  private readonly tileAllocator: TileAllocator;
  private readonly stepGenerator: StepGenerator;
  private stepMachine?: StepMachine;
  private preOpenedWindows: Element[] = [];
  private previewing = false;
  private preparing = false;
  private runGeneration = 0;
  private activeRunGeneration?: number;
  // 保存最近一次成功 preview 拉回的订单簿及其对应的 cxobStore 连接代次，
  // 仅在 runAuto 紧接且未发生重连重置的 execute({ reusePreviewBooks: true }) 中消费一次，
  // 避免外部 context 下 preview 刚刷新成功、execute 却回退到过期 cxobStore。
  private lastPreviewBooks?: Map<string, PrunApi.CXBroker>;
  private lastPreviewBooksResetVersion?: number;

  constructor(private options: ActionRunnerOptions) {
    this.tileAllocator = new TileAllocator(options);
    this.stepGenerator = new StepGenerator(options);
  }

  get log() {
    return this.options.log;
  }

  get isRunning() {
    return this.stepMachine?.isRunning ?? false;
  }

  async preview(
    pkg: UserData.ActionPackageData,
    config: ActionPackageConfig,
    options?: { forceRefresh?: boolean },
  ) {
    if (this.isRunning || this.preparing) {
      this.log.error('操作包已在运行中');
      return false;
    }
    if (this.previewing) {
      this.log.error('操作包正在预览中');
      return false;
    }
    this.previewing = true;
    this.lastPreviewBooks = undefined;
    this.lastPreviewBooksResetVersion = undefined;
    const startResetVersion = cxobStore.resetVersion.value;
    try {
      // 创建基础副本以防止执行或补拉期间外部修改导致前后两轮快照不一致。
      const basePkg = structuredClone(deepToRaw(pkg));
      const copy = structuredClone(basePkg);
      const forceRefresh = options?.forceRefresh === true;
      // 用户显式触发预览/自动时，先刷新 CX Buy / CX Sell 目标盘口再生成步骤，
      // 避免过期 cxobStore 导致 CX Buy 在 generateSteps 阶段误判缺货或截断购买量。
      const attemptedTickers = new Set<string>();
      const refreshedBooks = forceRefresh
        ? await this.preRefreshTargetPriceData(basePkg, config, attemptedTickers)
        : new Map<string, PrunApi.CXBroker>();
      const getOrderBook: OrderBookLookup = cxTicker => refreshedBooks.get(cxTicker.toUpperCase());
      const bufferedLogs: Array<{ tag: LogTag; msg: string }> = [];
      const previewGenerator = new StepGenerator({
        log: new Logger((tag, msg) => bufferedLogs.push({ tag, msg })),
        onStatusChanged: status => this.options.onStatusChanged(status),
      });
      const flushLogs = () => {
        for (const entry of bufferedLogs) {
          this.log.logMessage(entry.tag, entry.msg);
        }
      };
      let { steps, fail } = await previewGenerator.generateSteps(copy, config, getOrderBook);
      if (steps.length === 0) {
        flushLogs();
        return false;
      }
      // 静默预加载其余 CXPO 价格数据（跳过已在上方刷新过的 ticker；触发器保持仅补拉缺失项）
      const preloadedCount = await this.preloadPriceData(
        steps,
        forceRefresh,
        attemptedTickers,
        refreshedBooks,
      );
      if (preloadedCount > 0) {
        // 补拉到新订单簿后用最新盘口重跑一次步骤生成，确保缺货校验与部分购买截断基于最新盘口，
        // 且仅输出最终一轮日志，避免重复告警。
        bufferedLogs.length = 0;
        ({ steps, fail } = await previewGenerator.generateSteps(
          structuredClone(basePkg),
          config,
          getOrderBook,
        ));
      }
      flushLogs();
      if (steps.length === 0) {
        return false;
      }
      if (fail) {
        this.log.info('已为有效操作生成步骤：');
      }
      // 计算总计并显示在最上方。
      const costByCurrency = new Map<string, number>();
      let missingPriceCount = 0;
      let buyWeight = 0;
      let buyVolume = 0;
      let transferWeight = 0;
      let transferVolume = 0;
      for (const step of steps) {
        const stepInfo = act.getActionStepInfo(step.type);
        if (stepInfo.cost) {
          const cost = stepInfo.cost(step, getOrderBook);
          if (cost !== undefined) {
            const exchange = (step as ActionStep & { exchange?: string }).exchange;
            const currency = exchangesStore.getByCode(exchange)?.currency.code ?? '?';
            costByCurrency.set(currency, (costByCurrency.get(currency) ?? 0) + cost);
          } else {
            missingPriceCount++;
          }
        }
        const ticker = (step as ActionStep & { ticker?: string }).ticker;
        if (!ticker && step.type !== 'MTRA_BATCH') {
          continue;
        }
        if (stepInfo.weight !== undefined) {
          const w = stepInfo.weight(step) ?? 0;
          if (step.type === 'CXPO_BUY') {
            buyWeight += w;
          } else if (step.type === 'MTRA_TRANSFER' || step.type === 'MTRA_BATCH') {
            transferWeight += w;
          }
        }
        if (stepInfo.volume !== undefined) {
          const v = stepInfo.volume(step) ?? 0;
          if (step.type === 'CXPO_BUY') {
            buyVolume += v;
          } else if (step.type === 'MTRA_TRANSFER' || step.type === 'MTRA_BATCH') {
            transferVolume += v;
          }
        }
      }
      const totalWeight = Math.max(buyWeight, transferWeight);
      const totalVolume = Math.max(buyVolume, transferVolume);
      const totalCost = [...costByCurrency.values()].reduce((s, v) => s + v, 0);
      if (totalCost > 0 || totalWeight > 0 || totalVolume > 0) {
        const parts: string[] = [];
        if (totalCost > 0 || missingPriceCount > 0) {
          const costParts = [...costByCurrency.entries()].map(
            ([currency, amount]) => `${fixed0(amount)} ${currency}`,
          );
          let costStr = `花费 ${costParts.join(' + ')}`;
          if (missingPriceCount > 0) {
            costStr += `（${missingPriceCount} 项暂无数据）`;
          }
          parts.push(costStr);
        }
        if (totalWeight > 0) {
          parts.push(`重量 ${fixed2(totalWeight)} t`);
        }
        if (totalVolume > 0) {
          parts.push(`体积 ${fixed2(totalVolume)} m3`);
        }
        this.log.summary(`总计：${parts.join('，')}`);
      }
      if (buyWeight > 0 || buyVolume > 0) {
        const buyParts: string[] = [];
        if (buyWeight > 0) {
          buyParts.push(`重量 ${fixed2(buyWeight)} t`);
        }
        if (buyVolume > 0) {
          buyParts.push(`体积 ${fixed2(buyVolume)} m3`);
        }
        this.log.summary(`购买：${buyParts.join('，')}`);
      }
      if (transferWeight > 0 || transferVolume > 0) {
        const transferParts: string[] = [];
        if (transferWeight > 0) {
          transferParts.push(`重量 ${fixed2(transferWeight)} t`);
        }
        if (transferVolume > 0) {
          transferParts.push(`体积 ${fixed2(transferVolume)} m3`);
        }
        this.log.summary(`转移：${transferParts.join('，')}`);
      }
      // 再显示每个步骤的详情（仅在预览展示层对同交易所连续 CXPO_BUY 步骤按价格偏离排序，
      // 不改变实际执行顺序）
      for (const step of sortPreviewStepsByDeviation(steps, getOrderBook)) {
        const stepInfo = act.getActionStepInfo(step.type);
        this.log.action(stepInfo.description(step, getOrderBook));
      }
      if (!fail && cxobStore.resetVersion.value === startResetVersion) {
        this.lastPreviewBooks = refreshedBooks;
        this.lastPreviewBooksResetVersion = startResetVersion;
      }
      return !fail;
    } finally {
      this.previewing = false;
    }
  }

  async execute(
    pkg: UserData.ActionPackageData,
    config: ActionPackageConfig,
    options?: { reusePreviewBooks?: boolean },
  ): Promise<boolean> {
    if (this.isRunning || this.preparing) {
      this.log.error('操作包已在运行中');
      return false;
    }
    if (this.previewing) {
      this.log.error('操作包正在预览中');
      return false;
    }
    const canReusePreview =
      options?.reusePreviewBooks === true &&
      this.lastPreviewBooks !== undefined &&
      this.lastPreviewBooksResetVersion === cxobStore.resetVersion.value;
    const previewBooks = canReusePreview ? this.lastPreviewBooks : undefined;
    this.lastPreviewBooks = undefined;
    this.lastPreviewBooksResetVersion = undefined;
    const runToken = ++this.runGeneration;
    this.activeRunGeneration = runToken;
    this.preparing = true;
    const isRunCancelled = () => this.activeRunGeneration !== runToken;
    let started = false;
    try {
      // 创建副本以防止执行期间的修改。
      const copy = structuredClone(deepToRaw(pkg));
      const getOrderBook: OrderBookLookup | undefined = previewBooks
        ? cxTicker => previewBooks.get(cxTicker.toUpperCase())
        : undefined;
      const { steps, fail } = await this.stepGenerator.generateSteps(copy, config, getOrderBook);
      if (isRunCancelled()) {
        return false;
      }
      if (fail) {
        this.log.error('操作包执行失败');
        return false;
      }
      this.log.info('操作包开始执行');
      if (this.options.isAutoAct()) {
        const opened = await this.preOpenTiles(steps, isRunCancelled);
        if (!opened || isRunCancelled()) {
          return false;
        }
      }
      const machine = new StepMachine(steps, {
        ...this.options,
        tileAllocator: this.tileAllocator,
        onEnd: (success: boolean) => {
          if (this.stepMachine !== machine) {
            return;
          }
          this.stepMachine = undefined;
          this.activeRunGeneration = undefined;
          this.closePreOpenedWindows();
          this.tileAllocator.closeTrackedWindows();
          if (success) {
            // 执行成功后自动关闭 ACT 执行窗口（失败/取消保留，便于查看日志）。
            this.closeActWindow();
          }
          this.options.onEnd(success);
        },
      });
      this.preparing = false;
      this.stepMachine = machine;
      started = true;
      machine.start();
      return true;
    } finally {
      if (!started && this.activeRunGeneration === runToken) {
        this.preparing = false;
        this.activeRunGeneration = undefined;
      }
    }
  }

  act() {
    this.stepMachine?.act();
    if (!this.stepMachine?.isRunning) {
      this.stepMachine = undefined;
    }
  }

  skip() {
    this.stepMachine?.skip();
    if (!this.stepMachine?.isRunning) {
      this.stepMachine = undefined;
    }
  }

  cancel() {
    this.lastPreviewBooks = undefined;
    this.lastPreviewBooksResetVersion = undefined;
    if (this.preparing) {
      this.runGeneration++;
      this.preparing = false;
      this.activeRunGeneration = undefined;
    }
    this.stepMachine?.cancel();
    this.stepMachine = undefined;
    this.closePreOpenedWindows();
    this.tileAllocator.closeTrackedWindows();
  }

  private async preRefreshTargetPriceData(
    pkg: UserData.ActionPackageData,
    config: ActionPackageConfig,
    attemptedTickers?: Set<string>,
  ) {
    const tickers = new Set<string>();
    const warByExchange = new Map<string, Record<string, number>>();
    const silentLog = new Logger(() => {});

    const getWarehouseStock = (exchange: string) => {
      let stock = warByExchange.get(exchange);
      if (stock !== undefined) {
        return stock;
      }
      stock = {};
      const naturalId = exchangesStore.getNaturalIdFromCode(exchange);
      const warehouse = warehousesStore.getByEntityNaturalId(naturalId);
      const inv = storagesStore.getById(warehouse?.storeId);
      if (inv) {
        for (const mat of inv.items) {
          const quantity = mat.quantity;
          if (quantity) {
            stock[quantity.material.ticker] = quantity.amount;
          }
        }
      }
      warByExchange.set(exchange, stock);
      return stock;
    };

    for (const action of pkg.actions) {
      if (action.type === 'CX Sell') {
        if (action.ticker && action.exchange && (action.amount ?? 0) > 0) {
          tickers.add(`${action.ticker.toUpperCase()}.${action.exchange.toUpperCase()}`);
        }
        continue;
      }
      if (action.type !== 'CX Buy' || !action.exchange || !action.group) {
        continue;
      }
      const group = pkg.groups.find(x => x.name === action.group);
      const groupInfo = group ? act.getMaterialGroupInfo(group.type) : undefined;
      if (!group || !groupInfo) {
        continue;
      }
      let materials: Record<string, number> | undefined;
      try {
        materials = await groupInfo.generateMaterialBill({
          data: group,
          config: config.materialGroups[group.name!] ?? {},
          globalOptions: config.globalOptions ?? {},
          log: silentLog,
          setStatus: status => this.options.onStatusChanged(status),
        });
      } catch {
        continue;
      }
      if (!materials) {
        continue;
      }
      const useCXInv = action.useCXInv ?? true;
      const allowUnfilled = action.allowUnfilled ?? false;
      const warehouse = useCXInv ? getWarehouseStock(action.exchange) : undefined;
      for (const [ticker, rawAmount] of Object.entries(materials)) {
        let amount = rawAmount;
        if (warehouse) {
          const stock = warehouse[ticker] ?? 0;
          const reserved = action.cxInvReserve?.[ticker] ?? 0;
          const used = Math.min(amount, Math.max(0, stock - reserved));
          warehouse[ticker] = stock - used;
          amount -= used;
        }
        if (amount <= 0) {
          continue;
        }
        const priceLimit = action.priceLimits?.[ticker] ?? Infinity;
        if (isNaN(priceLimit) || (allowUnfilled && !isFinite(priceLimit))) {
          continue;
        }
        tickers.add(`${ticker.toUpperCase()}.${action.exchange.toUpperCase()}`);
      }
    }

    if (attemptedTickers) {
      for (const ticker of tickers) {
        attemptedTickers.add(ticker);
      }
    }
    return await this.fetchBrokerDataBatch([...tickers]);
  }

  private async preloadPriceData(
    steps: ActionStep[],
    forceRefresh: boolean,
    alreadyAttempted: ReadonlySet<string>,
    refreshedBooks: Map<string, PrunApi.CXBroker>,
  ) {
    const cxTickers = [
      ...new Set(
        steps
          .filter(s => s.type === 'CXPO_BUY' || s.type === 'CXPO_SELL')
          .map(s => {
            const data = s as ActionStep & { ticker: string; exchange: string };
            return `${data.ticker.toUpperCase()}.${data.exchange.toUpperCase()}`;
          })
          .filter(
            cxTicker =>
              !alreadyAttempted.has(cxTicker) &&
              !refreshedBooks.has(cxTicker) &&
              (forceRefresh || !cxobStore.getByTicker(cxTicker)),
          ),
      ),
    ];
    const beforeSize = refreshedBooks.size;
    const fetched = await this.fetchBrokerDataBatch(cxTickers);
    for (const [cxTicker, broker] of fetched) {
      refreshedBooks.set(cxTicker, broker);
    }
    return refreshedBooks.size - beforeSize;
  }

  private async fetchBrokerDataBatch(cxTickers: readonly string[]) {
    const books = new Map<string, PrunApi.CXBroker>();
    if (cxTickers.length === 0) {
      return books;
    }
    this.options.onStatusChanged(`正在获取 ${cxTickers.length} 个订单簿数据...`);
    const PRELOAD_CONCURRENCY = 6;
    let index = 0;
    const workerCount = Math.min(PRELOAD_CONCURRENCY, cxTickers.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (index < cxTickers.length) {
          const cxTicker = cxTickers[index++]!;
          const broker = await socketGetBrokerData(cxTicker, 5000).catch(() => undefined);
          if (broker) {
            books.set(cxTicker.toUpperCase(), broker);
          }
        }
      }),
    );
    return books;
  }

  private async preOpenTiles(steps: ActionStep[], isCancelled: () => boolean): Promise<boolean> {
    if (isCancelled()) {
      return false;
    }
    // CXPO_BUY 直接通过游戏 socket 下单，无需预开 CXPO 窗口。
    const commands = new Set<string>();
    for (const step of steps) {
      if (step.type === 'CXPO_SELL') {
        const data = step as ActionStep & { ticker: string; exchange: string };
        commands.add(`CXPO ${data.ticker}.${data.exchange}`);
      }
    }
    if (commands.size === 0) {
      return true;
    }
    this.log.info(`正在预加载 ${commands.size} 个交易所窗口...`);
    try {
      for (const command of commands) {
        if (isCancelled()) {
          return false;
        }
        this.options.onStatusChanged(`正在打开 ${command}...`);
        const window = await showBuffer(command, { force: true, autoSubmit: true });
        if (window !== undefined) {
          if (isCancelled()) {
            closeWindow(window);
            return false;
          }
          // 静默模式：隐藏预开窗口
          hideWindow(window);
          this.preOpenedWindows.push(window);
        }
      }
      if (isCancelled()) {
        return false;
      }
      this.options.onStatusChanged('等待订单簿数据加载...');
      await sleep(1000);
      if (isCancelled()) {
        return false;
      }
      this.log.info('交易所窗口预加载完成');
      return true;
    } catch (e) {
      if (!isCancelled()) {
        this.log.error(`预加载交易所窗口失败：${e instanceof Error ? e.message : String(e)}`);
        this.closePreOpenedWindows();
      }
      return false;
    }
  }

  private closePreOpenedWindows() {
    for (const win of this.preOpenedWindows) {
      closeWindow(win);
    }
    this.preOpenedWindows = [];
  }

  /** 关闭 ACT 执行窗口（承载 ACT 面板的窗口）。 */
  private closeActWindow() {
    const win = this.options.tile.frame.closest(`.${C.Window.window}`);
    if (win) {
      closeWindow(win);
    }
  }
}
