import PrunButton from '@src/components/PrunButton.vue';
import { getI18nValue } from '@src/infrastructure/prun-ui/i18n';
import { getSliderRange, setSliderValue } from '@src/infrastructure/prun-ui/utils/set-slider-value';
import { clickElement } from '@src/utils/dom';
import { hasMountedUi } from '@src/utils/mount-ui-once';
import { refAnimationFrame } from '@src/utils/reactive-dom';

// SHYP 项目详情页有「开始」和「分配」两条指令行（均为 FormComponent.containerCommand），
// 只按按钮文案定位「分配」，不依赖指令行顺序；找不到目标指令时直接不挂按钮。
function findAssignCommand(form: Element) {
  const label = getI18nValue('MaterialAssignment.action.assign', 'Assign').trim();
  const commands = _$$(form, C.FormComponent.containerCommand);
  for (const command of commands) {
    // 逐按钮匹配，避免注入后行内首个按钮变成插件自己的 ALL。
    const button = _$$(command, C.Button.btn).find(x => x.textContent?.trim() === label);
    if (button) {
      return button;
    }
  }
  return undefined;
}

// 材料分配表：表头含「分配」列。把滑块查找限制在该表内，
// 避免表单内其它滑块（若以后新增）也被 ALL 调到最大。
function findMaterialsTable(form: Element) {
  const header = getI18nValue('MaterialAssignment.table.assignment', 'Assign').trim();
  const tables = _$$(form, 'table');
  return tables.find(table =>
    Array.from(table.querySelectorAll('thead th')).some(th => th.textContent?.trim() === header),
  );
}

// 取刻度里数值最大的那个（不假定最后一个刻度就是最大值或刻度一定存在）。
// 没有可用刻度时回退到点击轨道最右端 + End 键的通用写入逻辑。
async function maximizeSlider(slider: HTMLElement) {
  const mark = slider.getElementsByClassName('rc-slider-mark').item(0);
  if (mark !== null) {
    let maxMark: HTMLElement | undefined;
    let maxValue = Number.NEGATIVE_INFINITY;
    for (const item of Array.from(mark.children) as HTMLElement[]) {
      const value = Number.parseFloat((item.textContent ?? '').replace(/,/g, ''));
      if (!Number.isFinite(value) || value <= maxValue) {
        continue;
      }
      maxValue = value;
      maxMark = item;
    }
    if (maxMark) {
      await clickElement(maxMark);
      return;
    }
  }
  const range = getSliderRange(slider);
  if (range) {
    await setSliderValue(slider, range.max);
  }
}

function onTileReady(tile: PrunTile) {
  subscribe($$(tile.anchor, 'rc-slider'), () => {
    const form = _$(tile.anchor, C.ShipyardProjects.form);
    if (!form || hasMountedUi(form, 'shyp-assign-all')) {
      return;
    }

    const assignButton = findAssignCommand(form);
    const table = findMaterialsTable(form);
    if (!assignButton || !table) {
      return;
    }

    const maxSliders = async () => {
      const sliders = Array.from(table.getElementsByClassName('rc-slider')) as HTMLElement[];
      for (const slider of sliders) {
        if (slider.classList.contains('rc-slider-disabled')) {
          continue;
        }
        await maximizeSlider(slider);
      }
    };

    const allSliders = table.getElementsByClassName('rc-slider');
    const disabledSliders = table.getElementsByClassName('rc-slider-disabled');
    const disabled = refAnimationFrame(
      table,
      () => allSliders.length === 0 || allSliders.length === disabledSliders.length,
    );

    createFragmentApp(() => (
      <span data-rp-ui="shyp-assign-all" style={{ marginRight: '4px' }}>
        <PrunButton primary disabled={disabled.value} onClick={maxSliders}>
          ALL
        </PrunButton>
      </span>
    )).before(assignButton);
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
