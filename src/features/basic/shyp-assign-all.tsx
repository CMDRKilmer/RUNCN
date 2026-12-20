import PrunButton from '@src/components/PrunButton.vue';
import { getI18nValue } from '@src/infrastructure/prun-ui/i18n';
import { getSliderRange, setSliderValue } from '@src/infrastructure/prun-ui/utils/set-slider-value';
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

// 直接取滑块 aria-valuemax 作为目标值，交给共享的已验证写入器：
// 不解析刻度显示文本（与本地化数字格式无关），写入器内部会校验写入结果并用
// Home/End 与方向键补齐，不依赖“点击刻度必然改值”的假设。
async function maximizeSlider(slider: HTMLElement) {
  const range = getSliderRange(slider);
  if (!range) {
    return;
  }
  await setSliderValue(slider, range.max);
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
