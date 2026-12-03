// 顶层浮层 Esc 关闭栈（LIFO）：多个 Overlay / 确认框堆叠时，只让最顶层响应 Esc。
type EscapeHandler = () => void;

const stack: EscapeHandler[] = [];
let listening = false;

function onKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented) {
    return;
  }
  const top = stack.at(-1);
  if (top === undefined) {
    return;
  }
  e.preventDefault();
  top();
}

export function registerEscapeHandler(handler: EscapeHandler): () => void {
  stack.push(handler);
  if (!listening) {
    window.addEventListener('keydown', onKeyDown);
    listening = true;
  }
  return () => {
    const index = stack.lastIndexOf(handler);
    if (index >= 0) {
      stack.splice(index, 1);
    }
    if (stack.length === 0 && listening) {
      window.removeEventListener('keydown', onKeyDown);
      listening = false;
    }
  };
}
