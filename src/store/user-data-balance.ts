// 兼容层：历史快照逻辑已迁到 core/finance/history.ts。
// 旧调用方（资产负债表、趋势、XIT SET FIN）暂时仍从这里导入，等旧页面删除后一并移除。
export {
  balanceHistory,
  canCollectFinDataPoint,
  collectFinDataPoint,
  deserializeBalanceSheetV1Data,
  deserializeBalanceSheetV2Data,
  deserializeBalanceSheetV3Data,
  lastBalance,
  nativeSummaries,
  previousBalance,
  serializeBalanceSheet,
  serializeBalanceSheetV3,
  trackBalanceHistory,
  type NativeSummaryEntry,
} from '@src/core/finance/history';
