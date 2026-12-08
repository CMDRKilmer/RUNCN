import { userData } from '@src/store/user-data';
import { userDataStore } from '@src/infrastructure/prun-api/data/user-data';
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import * as boardApi from '@src/infrastructure/org-api/board';

export interface StartupReportDeps {
  enabled: boolean;
  prunUsername: string | undefined;
  companyCode: string | undefined;
  reportUser: typeof boardApi.reportUser;
}

// 启动时按需上报当前 PrUn 用户在线（ORG NON_ORG 统计的来源）。
// 仅在用户显式启用 settings.reportUserOnStartup 时发送；默认关闭时不发起任何请求。
// 注意：必须从 userDataStore 取当前登录用户的 username，
//       usersStore.all 缓存了所有见过的用户（含同公司他人），取 [0] 是错的。
// 失败不阻塞扩展加载。
export async function reportExtensionUserOnStartup(
  deps: StartupReportDeps = {
    enabled: userData.settings.reportUserOnStartup === true,
    prunUsername: userDataStore.username,
    companyCode: companyStore.value?.code,
    reportUser: boardApi.reportUser,
  },
): Promise<boolean> {
  if (!deps.enabled) {
    return false;
  }
  const { prunUsername, companyCode } = deps;
  if (!prunUsername || !companyCode) {
    return false;
  }
  try {
    await deps.reportUser({
      prunUsername,
      companyCode,
      displayName: prunUsername,
    });
    return true;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      console.debug('[ORG] Startup user report request was aborted.');
      return false;
    }
    const detail = err instanceof Error ? err.toString() : String(err);
    console.warn(`[ORG] Failed to report extension user: ${detail}`);
    return false;
  }
}
