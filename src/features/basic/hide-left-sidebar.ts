import css from '@src/utils/css-utils.module.css';
import $style from './hide-left-sidebar.module.css';
import { mountOnce } from '@src/utils/mount-ui-once';
import { userData } from '@src/store/user-data';

const hiddenClass = 'rp-hide-left-sidebar';

function createMenuItem() {
  const item = document.createElement('div');
  item.className = C.MenuHeadItem.item;
  item.dataset.rpUi = 'hide-left-sidebar';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = $style.menuButton;

  const arrow = document.createElement('span');
  arrow.className = $style.arrow;
  arrow.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  button.append(arrow, label);

  const update = () => {
    const hidden = userData.settings.hideLeftSidebar === true;
    arrow.textContent = hidden ? '▶' : '◀';
    label.textContent = hidden ? '显示左侧栏' : '隐藏左侧栏';
    button.title = label.textContent;
    button.setAttribute('aria-label', label.textContent);
  };

  button.addEventListener('click', () => {
    userData.settings.hideLeftSidebar = !userData.settings.hideLeftSidebar;
    document.body.classList.toggle(hiddenClass, userData.settings.hideLeftSidebar);
    update();
  });

  update();
  item.append(button);
  return item;
}

function init() {
  applyCssRule(`.${hiddenClass} .${C.Frame.sidebar}`, css.hidden);
  document.body.classList.toggle(hiddenClass, userData.settings.hideLeftSidebar === true);
  subscribe($$(document, C.MenuHeadItem.menu), async menu => {
    const firstItem = await $(menu, C.MenuHeadItem.item);
    if (!menu.isConnected) {
      return;
    }
    mountOnce(menu, 'hide-left-sidebar', () => {
      firstItem.before(createMenuItem());
    });
  });
}

features.add(import.meta.url, init, '在右上角账号菜单中增加隐藏左侧栏的按钮。');
