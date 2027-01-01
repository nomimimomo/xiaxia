// Ratios are session-only. The v3.9 bookmark store persists just the identity.
const ratios = new Map();
export function rememberRatio(key, mark) {
  ratios.delete(key);
  ratios.set(key, mark);
  if (ratios.size > 64) ratios.delete(ratios.keys().next().value);
}

export function resumeRatio(key, mark) {
  const last = ratios.get(key);
  return last && last.savedFloor === mark.savedFloor && last.sourceId === mark.sourceId
    ? last.scrollRatio : mark.scrollRatio;
}

export function createAnchorTracker({ getSession, getContainer, onCommit, throttleMs = 600 }) {
  let current, suspended = false;
  const flush = () => current?.flush();
  function detach() {
    const binding = current;
    if (!binding) return;
    binding.flush();
    current = null;
    binding.dispose();
  }
  function setSuspended(value) {
    suspended = Boolean(value);
    if (suspended) current?.discard();
  }

  function attach(cards) {
    detach();
    const root = getContainer();
    if (!root) return;
    const doc = root.ownerDocument ?? globalThis.document;
    const win = doc?.defaultView ?? globalThis.window ?? globalThis;
    const viewport = win.visualViewport;
    const epoch = () => {
      const session = getSession();
      return session?.sessionEpoch ?? session?.epoch ?? session;
    };
    const capturedEpoch = epoch();
    const nodes = Array.from(cards ?? root.querySelectorAll?.("[data-entry-id],[data-sj-floor]") ?? []);
    const cleanups = [];
    let observer, timer, composing = false, keyboard = false;
    let height = viewport?.height;
    const binding = current = { flush: commit, discard, dispose() {
      observer?.disconnect();
      for (const remove of cleanups) remove();
      discard();
    }};
    function listen(target, name, fn) {
      target?.addEventListener?.(name, fn, true);
      cleanups.push(() => target?.removeEventListener?.(name, fn, true));
    }
    function frozen() {
      return binding !== current || suspended || doc?.hidden || composing || keyboard ||
        capturedEpoch == null || capturedEpoch !== epoch();
    }
    function discard() {
      clearTimeout(timer);
      timer = undefined;
    }
    function schedule() {
      if (frozen() || timer !== undefined) return;
      timer = setTimeout(commit, throttleMs);
    }
    // Read geometry once per trailing tick. IO entries contain only deltas,
    // and a tall card may span the entire band without crossing a threshold.
    function commit() {
      if (timer === undefined) return;
      discard();
      if (frozen()) return;
      const box = root.getBoundingClientRect?.();
      if (!box || box.bottom <= box.top) return;
      const line = box.top + (box.bottom - box.top) * 0.25;
      let best, distance = Infinity;
      for (const node of nodes) {
        const rect = node.getBoundingClientRect?.();
        if (!rect || rect.bottom <= box.top || rect.top >= box.bottom || rect.bottom <= rect.top) continue;
        const delta = Math.max(0, rect.top - line, line - rect.bottom);
        if (delta < distance) {
          distance = delta;
          best = node.dataset;
        }
      }
      if (!best) return;
      const range = root.scrollHeight - root.clientHeight;
      const scrollRatio = range > 0 ? Math.max(0, Math.min(1, (root.scrollTop || 0) / range)) : 0;
      onCommit({ entryId: best.entryId, savedFloor: Number(best.sjFloor), sourceId: best.sourceId, scrollRatio });
    }
    function resize() {
      const active = doc?.activeElement;
      const editing = active?.isContentEditable || /^(INPUT|TEXTAREA)$/i.test(active?.tagName);
      keyboard = editing && Math.abs(height - viewport.height) > 120;
      if (keyboard) discard();
      else height = viewport.height;
    }
    listen(viewport, "resize", resize);
    listen(doc, "focusout", () => { keyboard = false; });
    listen(doc, "compositionstart", () => { composing = true; discard(); });
    listen(doc, "compositionend", () => { composing = false; });
    listen(doc, "visibilitychange", () => { if (doc.hidden) discard(); });
    listen(win, "pagehide", commit);
    listen(root, "scroll", schedule);
    const IO = win.IntersectionObserver ?? globalThis.IntersectionObserver;
    if (typeof IO === "function") {
      observer = new IO(entries => {
        if (entries.some(entry => entry.isIntersecting)) schedule();
      }, { root, threshold: [0, 0.25, 0.5], rootMargin: "-12% 0px -55% 0px" });
      for (const node of nodes) observer.observe(node);
    }
  }
  return { attach, detach, flush, setSuspended };
}
