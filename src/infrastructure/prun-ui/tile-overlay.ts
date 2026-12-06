import Overlay from '@src/components/Overlay.vue';
import ActionConfirmationOverlay from '@src/components/ActionConfirmationOverlay.vue';
import $style from './confirmation-overlay.module.css';

export function showTileOverlay<T extends Component>(
  baseElementOrEvent: Element | Event,
  component: T,
  rootProps?: ExtractComponentProps<T>,
  options?: { dismissible?: boolean },
) {
  const container = findMountContainer(baseElementOrEvent);
  if (!container) {
    return;
  }
  const scrollView = _$(container, C.ScrollView.view);
  if (!scrollView) {
    return;
  }
  const children = Array.from(scrollView.children) as HTMLElement[];
  for (const child of children) {
    child.style.display = 'none';
  }
  const fragmentApp = createFragmentApp(Overlay, {
    child: component,
    props: rootProps,
    dismissible: options?.dismissible ?? true,
    onClose: () => {
      fragmentApp.unmount();
      for (const child of children) {
        child.style.display = '';
      }
    },
  });
  fragmentApp.appendTo(scrollView);
  scrollView.scrollTop = 0;
}

export function showConfirmationOverlay(
  baseElementOrEvent: Element | Event,
  onConfirm: () => void,
  options?: {
    message?: string;
    confirmLabel?: string;
    // 取消按钮 / Esc / 点外部都会走这里；确认走 onConfirm，两者互斥。
    onCancel?: () => void;
  },
) {
  // 走 Overlay 外壳，不挂原生 ActionFeedback__overlay / ActionConfirmationOverlay__container：
  // ACT 与快速补油的反馈等待按这两个类识别「原生确认浮层」并自动点第二个按钮，
  // 扩展自己的确认弹窗带上它们会被当成原生反馈误点。
  const message = options?.message ?? 'Are you sure?';
  const confirmLabel = options?.confirmLabel ?? 'Confirm';
  const container = findMountContainer(baseElementOrEvent);
  if (!container) {
    return;
  }
  const fragmentApp = createFragmentApp(Overlay, {
    child: ActionConfirmationOverlay,
    props: {
      message,
      confirmLabel,
      onConfirm: () => {
        fragmentApp.unmount();
        onConfirm();
      },
    },
    rootClass: $style.confirmation,
    onClose: () => {
      fragmentApp.unmount();
      options?.onCancel?.();
    },
  });
  fragmentApp.appendTo(container);
}

function findMountContainer(baseElementOrEvent: Element | Event) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const target = (baseElementOrEvent as any).target
    ? ((baseElementOrEvent as Event).target as Element)
    : (baseElementOrEvent as Element);
  return target.closest(`.${C.TileFrame.anchor}`);
}
