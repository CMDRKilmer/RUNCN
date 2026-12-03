import { formatPliCogcLabel } from '@src/core/cogc-programs';
import { fetchPlanetCogc } from '@src/infrastructure/fio/planet-cogc';
import { planetsStore } from '@src/infrastructure/prun-api/data/planets';
import { getI18nValue } from '@src/infrastructure/prun-ui/i18n';

function onTileReady(tile: PrunTile) {
  const localizedLabel = getI18nValue('PlanetaryProjects.COGC', 'Chamber of Global Commerce');
  subscribe($$(tile.anchor, C.PlanetaryProjectsList.row), async row => {
    const link = await $(row, C.Link.link);
    if (link.textContent !== localizedLabel) {
      return;
    }
    const planetId = planetsStore.find(tile.parameter)?.naturalId ?? tile.parameter;
    if (planetId === undefined || planetId === '') {
      return;
    }

    const cogc = await fetchPlanetCogc(planetId);
    if (cogc === undefined || !link.isConnected) {
      return;
    }

    link.textContent = formatPliCogcLabel(cogc, Date.now(), x => getI18nValue(x));
  });
}

function init() {
  tiles.observe('PLI', onTileReady);
}

features.add(import.meta.url, init, 'PLI：在"全球商业商会"行标签后以中文显示当前 CoGC 计划状态。');
