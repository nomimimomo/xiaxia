// Pointer long-press & context-menu gesture helper (frontend interaction layer).
export function bindLongPress(node, action) {
  let timer, start;
  const clear = () => {
    clearTimeout(timer);
    timer = null;
  };
  node.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button,input,textarea,select,a"))
      return;
    start = [e.clientX, e.clientY];
    timer = setTimeout(() => {
      timer = null;
      action();
    }, 650);
  });
  node.addEventListener("pointermove", (e) => {
    if (start && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 10)
      clear();
  });
  for (const name of ["pointerup", "pointercancel", "pointerleave"])
    node.addEventListener(name, clear);
  node.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    clear();
    action();
  });
}
