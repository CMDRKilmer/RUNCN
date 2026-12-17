import { screensStore } from '@src/infrastructure/prun-api/data/screens';
import { refTextContent } from '@src/utils/reactive-dom';
import { reachableAlerts } from '@src/core/alerts';

// The game's AlertsHeadItem.componentDidUpdate rewrites document.title on every
// update ("(N)  Prosperous Universe"), which would fight this feature and make
// the tab title flicker. Swallow only those game-owned titles.
const GAME_TITLE = /^\s*(?:\(\d+\)\s+)?Prosperous Universe\s*$/;

function ignoreGameTitleWrites() {
  const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'title');
  const getTitle = descriptor?.get;
  const setTitle = descriptor?.set;
  if (getTitle === undefined || setTitle === undefined) {
    return;
  }
  Object.defineProperty(document, 'title', {
    configurable: true,
    enumerable: true,
    get: () => getTitle.call(document),
    set: (value: string) => {
      if (GAME_TITLE.test(value)) {
        return;
      }
      setTitle.call(document, value);
    },
  });
}

async function init() {
  ignoreGameTitleWrites();
  const title = await $(document, 'title');
  const titleText = refTextContent(title);
  const newTitleText = computed(() => {
    const screenName = screensStore.current.value?.name;
    const notificationCount = reachableAlerts.value?.filter(x => !x.seen).length ?? 0;
    let title = 'Prosperous Universe';
    if (screenName !== undefined) {
      title = `${screenName} - ${title}`;
    }
    if (notificationCount > 0) {
      title = `(${notificationCount}) ${title}`;
    }
    return title;
  });
  watchEffect(() => {
    if (titleText.value !== newTitleText.value) {
      title.textContent = newTitleText.value;
    }
  });
}

features.add(import.meta.url, init, '根据当前屏幕重命名浏览器标签页');
