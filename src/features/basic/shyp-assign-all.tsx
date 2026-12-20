import PrunButton from '@src/components/PrunButton.vue';
import { clickElement } from '@src/utils/dom';
import { hasMountedUi } from '@src/utils/mount-ui-once';
import { refAnimationFrame } from '@src/utils/reactive-dom';

function onTileReady(tile: PrunTile) {
  subscribe($$(tile.anchor, 'rc-slider'), () => {
    const form = _$(tile.anchor, C.ShipyardProjects.form);
    if (!form || hasMountedUi(form, 'shyp-assign-all')) {
      return;
    }

    // 详情页末尾的「分配」指令行；前面可能还有一个「开始」指令行。
    const commands = _$$(form, C.FormComponent.containerCommand);
    const command = commands.at(-1);
    if (!command) {
      return;
    }
    const input = _$(command, C.FormComponent.input);
    const nativeButton = input ? _$(input, C.Button.btn) : undefined;
    if (!input || !nativeButton) {
      return;
    }

    const maxSliders = async () => {
      const sliders = Array.from(form.getElementsByClassName('rc-slider')) as HTMLElement[];
      for (const slider of sliders) {
        if (slider.classList.contains('rc-slider-disabled')) {
          continue;
        }
        const mark = slider.getElementsByClassName('rc-slider-mark')[0] as HTMLElement | undefined;
        const maxMark = mark?.lastElementChild as HTMLElement | undefined;
        if (!maxMark) {
          continue;
        }
        await clickElement(maxMark);
      }
    };

    const allSliders = form.getElementsByClassName('rc-slider');
    const disabledSliders = form.getElementsByClassName('rc-slider-disabled');
    const disabled = refAnimationFrame(
      form,
      () => allSliders.length === 0 || allSliders.length === disabledSliders.length,
    );

    createFragmentApp(() => (
      <span data-rp-ui="shyp-assign-all" style={{ marginRight: '4px' }}>
        <PrunButton primary disabled={disabled.value} onClick={maxSliders}>
          ALL
        </PrunButton>
      </span>
    )).before(nativeButton);
  });
}

function init() {
  tiles.observe('SHYP', onTileReady);
}

features.add(
  import.meta.url,
  init,
  'SHYP：在材料分配指令旁添加 ALL 按钮，一键把所有滑块调到最大。',
);
