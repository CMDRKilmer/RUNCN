import { setBufferSize } from '@src/infrastructure/prun-ui/buffers';
import onNodeDisconnected from '@src/utils/on-node-disconnected';

const MIN_WIDTH = 450;
const MIN_HEIGHT = 300;
const observers = new WeakMap<HTMLElement, MutationObserver>();

function onTileReady(tile: PrunTile) {
  const frame = tile.frame;
  let scheduled = false;
  let settleFrames = 0;

  const measure = () => {
    scheduled = false;
    if (!frame.isConnected) {
      return;
    }

    const waypoints = frame.querySelector<HTMLElement>('[class*="Waypoints__container"]');
    if (!waypoints) {
      return;
    }

    const columns = Array.from(waypoints.children).filter(x =>
      x.className.includes('Waypoint__container'),
    ).length;
    if (columns === 0) {
      return;
    }

    const win = tile.frame.closest<HTMLElement>(`.${C.Window.window}`);
    const body = win?.querySelector<HTMLElement>(`.${C.Window.body}`);
    if (!body || body.clientWidth === 0) {
      return;
    }

    const horizontalChrome = body.clientWidth - waypoints.clientWidth;
    const width = Math.max(
      MIN_WIDTH,
      Math.ceil(waypoints.scrollWidth + Math.max(0, horizontalChrome)),
    );

    let height = body.clientHeight;
    const scroll = waypoints.closest<HTMLElement>('[class*="ScrollView__view"]');
    if (scroll && scroll.clientHeight > 0) {
      const verticalChrome = body.clientHeight - scroll.clientHeight;
      const content = scroll.firstElementChild as HTMLElement | null;
      const contentHeight = content ? content.getBoundingClientRect().height : scroll.scrollHeight;
      height = Math.max(MIN_HEIGHT, Math.ceil(contentHeight + Math.max(0, verticalChrome)));
    }

    const widthChanged = Math.abs(body.clientWidth - width) > 2;
    const heightChanged = Math.abs(body.clientHeight - height) > 2;
    if (!widthChanged && !heightChanged) {
      settleFrames = 0;
      return;
    }
    if (settleFrames >= 3) {
      return;
    }

    settleFrames++;
    setBufferSize(tile.id, width, height);
    scheduleMeasure();
  };

  const scheduleMeasure = () => {
    if (scheduled) {
      return;
    }
    scheduled = true;
    requestAnimationFrame(measure);
  };

  observers.get(frame)?.disconnect();
  const observer = new MutationObserver(scheduleMeasure);
  observer.observe(frame, { childList: true, subtree: true });
  observers.set(frame, observer);
  scheduleMeasure();
  const retryTimers = [100, 300, 1000, 2000].map(delay =>
    window.setTimeout(scheduleMeasure, delay),
  );
  onNodeDisconnected(tile.frame, () => {
    observer.disconnect();
    for (const timer of retryTimers) {
      window.clearTimeout(timer);
    }
    if (observers.get(frame) === observer) {
      observers.delete(frame);
    }
  });
}

function init() {
  tiles.observe('RTE', onTileReady);
}

features.add(import.meta.url, init, 'RTE：路径点详情按内容自动调整窗口宽度和高度。');
