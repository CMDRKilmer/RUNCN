import type { Ref } from 'vue';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import { planetsStore } from '@src/infrastructure/prun-api/data/planets';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { loadPlanetEnvironment } from './plan-planet';
import { getAddedPermits, type PlanCompanyHq } from './plan-production';

// 已有基地不重复叠加当前许可证；新星球或扩建时按新增许可证数折算公司总部加成。
export function getPlanAddedPermits(planetInput: string, permits: number) {
  const input = planetInput.trim();
  if (!input) {
    return getAddedPermits(permits);
  }
  const naturalId = planetsStore.find(input)?.naturalId ?? input;
  const existingSite = sitesStore.getByPlanetNaturalId(naturalId);
  return getAddedPermits(permits, existingSite?.investedPermits);
}

export function usePlanCompanyHq(refresh?: Ref<number>) {
  const hqId = computed(() =>
    getEntityNaturalIdFromAddress(companyStore.value?.headquarters?.address),
  );
  const hqPlanet = shallowRef<{ id: string; faction: string | null | undefined }>();

  watch(
    () => [hqId.value, refresh?.value] as const,
    async ([id], _, onCleanup) => {
      let active = true;
      onCleanup(() => {
        active = false;
      });
      if (id === undefined) {
        hqPlanet.value = undefined;
        return;
      }
      const env = await loadPlanetEnvironment(id);
      if (active) {
        hqPlanet.value = { id, faction: env?.factionCode };
      }
    },
    { immediate: true },
  );

  return computed<PlanCompanyHq | undefined>(() => {
    const current = companyStore.value?.headquarters;
    const location = hqPlanet.value;
    if (
      current === undefined ||
      location === undefined ||
      location.id !== hqId.value ||
      location.faction === undefined ||
      !Number.isFinite(current.basePermits) ||
      current.basePermits <= 0 ||
      !Number.isFinite(current.usedBasePermits) ||
      current.usedBasePermits < 0
    ) {
      return undefined;
    }
    return {
      faction: location.faction,
      usedPermits: current.usedBasePermits,
      totalPermits: current.basePermits,
    };
  });
}
