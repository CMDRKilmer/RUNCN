import { formatPliCogcLabel } from '@src/core/cogc-programs';
import { cogcsStore, requestPlanetCogc } from '@src/infrastructure/prun-api/data/cogcs';
import { getI18nValue } from '@src/infrastructure/prun-ui/i18n';

function onTileReady(tile: PrunTile) {
  const planetParam = tile.parameter;
  if (planetParam === undefined || planetParam === '') {
    return;
  }
  const localizedLabel = getI18nValue('PlanetaryProjects.COGC', 'Chamber of Global Commerce');
  subscribe($$(tile.anchor, C.PlanetaryProjectsList.row), async row => {
    const link = await $(row, C.Link.link);
    if (link.textContent !== localizedLabel) {
      return;
    }

    const cogc = computed(() => cogcsStore.findByPlanet(planetParam));
    if (cogc.value === undefined) {
      requestPlanetCogc(planetParam);
    }

    const stop = watch(
      cogc,
      info => {
        if (!link.isConnected) {
          stop();
          return;
        }
        if (info === undefined) {
          return;
        }
        link.textContent = formatPliCogcLabel(info, Date.now(), x => getI18nValue(x));
      },
      { immediate: true },
    );
  });
}

function init() {
  tiles.observe('PLI', onTileReady);
}

features.add(import.meta.url, init, 'PLI：在"全球商业商会"行标签后以中文显示当前 CoGC 计划状态。');
