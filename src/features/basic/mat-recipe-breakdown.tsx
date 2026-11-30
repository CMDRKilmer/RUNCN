import ContextControlsItem from '@src/components/ContextControlsItem.vue';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';

function onTileReady(tile: PrunTile) {
  subscribe($$(tile.frame, C.ContextControls.container), context => {
    createFragmentApp(() => {
      const material = materialsStore.getByTicker(tile.parameter);
      return material ? (
        <ContextControlsItem cmd={`XIT RECIPE ${material.ticker}`} display="多级拆料" />
      ) : null;
    }).appendTo(context);
  });
}

function init() {
  tiles.observe('MAT', onTileReady);
}

features.add(import.meta.url, init, 'MAT：添加多级配方拆料入口。');
