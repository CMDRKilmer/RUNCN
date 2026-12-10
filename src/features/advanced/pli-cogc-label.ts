import { formatPliCogcLabel } from '@src/core/cogc-programs';
import { cogcsStore, requestPlanetCogc } from '@src/infrastructure/prun-api/data/cogcs';
import { getI18nValue } from '@src/infrastructure/prun-ui/i18n';
import { watchEffectWhileNodeAlive } from '@src/utils/watch';

function onTileReady(tile: PrunTile) {
  const planetParam = tile.parameter;
  if (planetParam === undefined || planetParam === '') {
    return;
  }
  const localizedLabel = getI18nValue('PlanetaryProjects.COGC', 'Chamber of Global Commerce');
  subscribe($$(tile.anchor, C.PlanetaryProjectsList.row), async row => {
    const link = await $(row, C.Link.link);
    if (!link.isConnected || link.textContent !== localizedLabel) {
      return;
    }

    watchEffectWhileNodeAlive(link, () => {
      const info = cogcsStore.findByPlanet(planetParam);
      if (info === undefined) {
        requestPlanetCogc(planetParam);
        return;
      }
      link.textContent = formatPliCogcLabel(info, Date.now(), x => getI18nValue(x));
    });
  });
}

function init() {
  tiles.observe('PLI', onTileReady);
}

features.add(import.meta.url, init, 'PLI：在"全球商业商会"行标签后以中文显示当前 CoGC 计划状态。');
