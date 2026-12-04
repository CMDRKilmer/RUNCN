import { context } from '@src/infrastructure/prun-api/data/screens';
import { companyContextId } from '@src/infrastructure/prun-api/data/user-data';

// 政府管理视图（URL 的 `context=` 是管理机构 id）里，服务器推的是政府自己的会计数据：
// 现金账户通常只有 ICA 有余额，收入和支出也是政府那份。公司会计消息只在该上下文
// 缺省或等于公司 id 时接受，否则政府数据会一直留在 store 里，切回公司视图后
// 页面还会因为「已有数据」不再请求。
export function isCompanyContext() {
  const urlContext = context.value;
  if (!urlContext || !companyContextId.value) {
    return true;
  }
  return urlContext === companyContextId.value;
}
