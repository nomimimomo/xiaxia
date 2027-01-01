// Dense host arrays use their original indices. Sparse metadata is sorted by floor.
const floorAt = (item, index) => typeof item === "number" ? item : item?.floor ?? index;
export function lowerBound(items, target, key = floorAt) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (key(items[mid], mid) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export const externalHidden = msg => Boolean(msg?.is_system) && msg.extra?.storyJournalHidden !== true;

export function resolveNearestVisible(floorsMeta, targetFloor, {
  preferNewer = true, isExternalHidden = externalHidden,
} = {}) {
  const list = floorsMeta ?? [];
  const empty = { status: "empty", floor: null, reason: "missing" };
  if (!Number.isSafeInteger(targetFloor) || targetFloor < 0) return empty;
  const floor = i => floorAt(list[i], i);
  const state = i => {
    const item = list[i];
    if (item == null || item.status === "missing") return "missing";
    return item.status === "external_hidden" || isExternalHidden(item.msg ?? item, floor(i))
      ? "external_hidden" : "visible";
  };
  let right = lowerBound(list, targetFloor), left = right - 1;
  const reason = right < list.length && floor(right) === targetFloor ? state(right) : "missing";
  while (left >= 0 || right < list.length) {
    const older = left >= 0 ? targetFloor - floor(left) : Infinity;
    const newer = right < list.length ? floor(right) - targetFloor : Infinity;
    const index = newer < older || (preferNewer && newer === older) ? right++ : left--;
    if (state(index) === "visible") return { status: "visible", floor: floor(index), index, reason };
  }
  return { ...empty, reason };
}

const active = new WeakMap();

// One in-flight navigation (including the highlight lifetime) per reader.
export function routeJump(request, deps, signal) {
  const owner = deps.owner ?? deps;
  active.get(owner)?.();
  const raf = deps.raf ?? globalThis.requestAnimationFrame?.bind(globalThis) ?? (fn => setTimeout(fn, 0));
  const cancel = deps.cancelRaf ?? globalThis.cancelAnimationFrame?.bind(globalThis) ?? clearTimeout;
  const epoch = deps.getEpoch?.();
  return new Promise((resolve, reject) => {
    let frame, timer, node, stopped = false;
    function cleanup() {
      stopped = true;
      if (frame != null) cancel(frame);
      clearTimeout(timer);
      node?.classList?.remove("is-sj-jump-target");
      signal?.removeEventListener("abort", abort);
      if (active.get(owner) === abort) active.delete(owner);
    }
    function abort() {
      cleanup();
      resolve({ status: "aborted" });
    }
    function stale() {
      return stopped || signal?.aborted || epoch !== deps.getEpoch?.();
    }
    function fail(error) {
      cleanup();
      reject(error);
    }
    active.set(owner, abort);
    if (stale()) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const target = request.targetFloor ?? request.savedFloor ?? request.floor;
      const hit = deps.resolveTarget?.(request) ??
        resolveNearestVisible(deps.floorsMeta, target, request);
      if (hit.status === "empty") {
        cleanup();
        return resolve(hit);
      }
      const index = hit.rowIndex ?? hit.index;
      const plan = { ...hit, index, pageIndex: Math.floor(index / (deps.pageSize ?? 60)),
        monthKey: hit.monthKey ?? deps.monthKey?.(index) };
      let attempts = 0;
      function scrollAndHighlight() {
        frame = undefined;
        if (stale()) return abort();
        try {
          node = deps.findTarget ? deps.findTarget(plan) :
            globalThis.document?.querySelector?.(`#chat .mes[mesid="${plan.floor}"]`);
          if (!node || node.isConnected === false) {
            if (++attempts < 3) frame = raf(scrollAndHighlight);
            else {
              cleanup();
              resolve({ ...plan, status: "not_loaded" });
            }
            return;
          }
          node.scrollIntoView?.({ block: "center", behavior: "instant" });
          // A page can reflow or change size. Restore the ratio only if
          // the resolved card would still be visible at that position.
          const panel = deps.container;
          if (panel && Number.isFinite(request.scrollRatio) && node.getBoundingClientRect) {
            const top = request.scrollRatio * Math.max(0, panel.scrollHeight - panel.clientHeight);
            const offset = top - panel.scrollTop;
            const box = panel.getBoundingClientRect(), rect = node.getBoundingClientRect();
            if (rect.bottom - offset > box.top && rect.top - offset < box.bottom) panel.scrollTop = top;
          }
          if (stale()) return abort();
          node.classList?.add("is-sj-jump-target");
          timer = setTimeout(cleanup, 1600);
          resolve({ ...plan, status: "ok" });
        } catch (error) { fail(error); }
      }
      const ready = () => {
        if (stale()) return abort();
        frame = raf(scrollAndHighlight);
      };
      const prepared = deps.prepareWindow?.(plan);
      if (prepared?.then) prepared.then(ready).catch(fail);
      else ready();
    } catch (error) { fail(error); }
  });
}
