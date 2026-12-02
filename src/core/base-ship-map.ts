import { computed } from 'vue';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';

// ── 星球编码 → 停靠在该基地的船 ────────────────────────────────────
// 船的「应答编码」是 registration（形如 AVI-xxxxx），不是船名：船名可能重复、
// 含中文或空格，不能作为命令参数。
//
// 只认实际停靠的船：地址解析出的 naturalId 属于自己的基地，且不在飞行中。
// 在途船只（原 XIT ABCC 的船槽用）随 FB 面板一起移除；需要看在途船时用 FLT。
// 数据随服务端推送实时更新：换账号、改船名、船起降、新建基地都无需配置或发版，
// 代码里也不含任何星球编码或船应答编码。
function baseNaturalIds(): Set<string> {
  return new Set(
    (sitesStore.all.value ?? [])
      .map(site => getEntityNaturalIdFromAddress(site.address)?.toLowerCase())
      .filter((id): id is string => !!id),
  );
}

export const shipsAtBaseMap = computed<Record<string, string[]>>(() => {
  const baseIds = baseNaturalIds();
  const result: Record<string, string[]> = {};
  for (const ship of shipsStore.all.value ?? []) {
    // 飞行中的船 address 为 null，且并不「停靠」在某基地，跳过。
    if (!ship.registration || ship.flightId) {
      continue;
    }
    const id = getEntityNaturalIdFromAddress(ship.address ?? undefined)?.toLowerCase();
    if (!id || !baseIds.has(id)) {
      continue;
    }
    (result[id] ??= []).push(ship.registration);
  }
  // 同一星球有多艘船时给一个稳定顺序，避免每次重算换来换去。
  for (const list of Object.values(result)) {
    list.sort((a, b) => a.localeCompare(b));
  }
  return result;
});
