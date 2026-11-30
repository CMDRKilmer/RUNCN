import { changeInputValue } from '@src/utils/dom';
import { correctMaterialCommand } from './material-commands';
import { correctPlanetCommand } from './planet-commands';
import { correctShipCommand } from './ship-commands';
import { correctSystemCommand } from './system-commands';
import { correctXitBinv } from './xit-binv';
import { correctXitWeb } from './xit-web';
import { correctXitWinv } from './xit-winv';
import { correctXitArgs } from '@src/infrastructure/prun-ui/buffers';

const transformers = [
  correctMaterialCommand,
  correctPlanetCommand,
  correctShipCommand,
  correctSystemCommand,
  correctXitBinv,
  correctXitWeb,
  correctXitWinv,
  correctXitArgs,
];

async function onSelectorReady(selector: HTMLElement) {
  const input: HTMLInputElement = await $(selector, C.PanelSelector.input);
  const form = input.form!;
  let skipCorrection = false;

  form.addEventListener('submit', ev => {
    if (skipCorrection) {
      skipCorrection = false;
      return;
    }

    const parts = input.value.split(' ');
    for (const transform of transformers) {
      transform(parts);
    }

    const command = parts.join(' ');
    if (input.value === command) {
      return;
    }

    ev.stopPropagation();
    ev.preventDefault();
    changeInputValue(input, command);
    setTimeout(() => form.requestSubmit(), 0);
    skipCorrection = true;
  });
}

function init() {
  subscribe($$(document, C.Tile.selector), onSelectorReady);
}

features.add(import.meta.url, init, '修正磁贴命令。');
