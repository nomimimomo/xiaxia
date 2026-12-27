// Geometry is computed from the visual viewport, which changes when the phone
// keyboard opens, the browser toolbar moves, the device rotates, or zoom changes.
export function panelRect(viewport, settings = {}, safe = {}) {
  const x = Number(viewport.offsetLeft) || 0;
  const y = Number(viewport.offsetTop) || 0;
  const vw = Math.max(1, Number(viewport.width) || 1);
  const vh = Math.max(1, Number(viewport.height) || 1);
  const inset = (side) => Math.max(0, Number(safe[side]) || 0);
  const gap = Math.min(8, vw / 20, vh / 20);
  const left = x + inset("left") + gap;
  const top = y + inset("top") + gap;
  const availableWidth = Math.max(
    1,
    vw - inset("left") - inset("right") - gap * 2,
  );
  const availableHeight = Math.max(
    1,
    vh - inset("top") - inset("bottom") - gap * 2,
  );
  const percent = (value, fallback) =>
    Math.max(50, Math.min(100, Number(value) || fallback)) / 100;
  const width = Math.min(
    960,
    availableWidth * percent(settings.panelWidth, 100),
  );
  const height = availableHeight * percent(settings.panelHeight, 96);
  return {
    left: left + (availableWidth - width) / 2,
    top: top + (availableHeight - height) / 2,
    width,
    height,
  };
}

export function computeViewportMetrics(vv, windowInnerHeight, { jitterThresholdPx = 60 } = {}) {
  const height = vv?.height ?? windowInnerHeight;
  const delta = vv ? windowInnerHeight - height - (vv.offsetTop || 0) : 0;
  const kbInset = delta >= jitterThresholdPx ? delta : 0;
  return { height, kbInset, keyboardOpen: kbInset > 0 };
}

export function bindPanelViewport(dialog, settings, host = window) {
  const probe = dialog.ownerDocument.createElement("div");
  probe.style.cssText =
    "position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
  dialog.ownerDocument.body.append(probe);
  const root = dialog.ownerDocument.documentElement;
  let frame = 0;
  const update = () => {
    frame = 0;
    if (!dialog.open) return;
    const vv = host.visualViewport;
    root?.classList?.add("sj-modal-open");
    const { height, kbInset, keyboardOpen } = computeViewportMetrics(vv, host.innerHeight);
    dialog.style.setProperty("--sj-vv-height", height + "px");
    dialog.style.setProperty("--sj-kb-inset", kbInset + "px");
    dialog.classList?.add("sj-viewport-bound");
    dialog.classList?.toggle("sj-compact-keyboard", keyboardOpen && height < 400);
    const viewport = vv ?? {
      width: host.innerWidth,
      height: host.innerHeight,
      offsetLeft: 0,
      offsetTop: 0,
    };
    const style = host.getComputedStyle(probe);
    const safe = Object.fromEntries(
      ["top", "right", "bottom", "left"].map((side) => [
        side,
        parseFloat(style.getPropertyValue("padding-" + side)) || 0,
      ]),
    );
    const rect = panelRect(viewport, settings(), safe);
    for (const [key, value] of Object.entries(rect))
      dialog.style.setProperty("--sj-panel-" + key, value + "px");
    const field = dialog.ownerDocument.activeElement;
    if (keyboardOpen && field?.matches?.("input, textarea, [contenteditable=true]") && dialog.contains(field))
      field.scrollIntoView?.({ block: "nearest" });
  };
  const schedule = () => {
    if (!frame) frame = host.requestAnimationFrame(update);
  };
  const targetEvents = [
    [host, "resize"],
    [host, "orientationchange"],
    [host.visualViewport, "resize"],
    [host.visualViewport, "scroll"],
  ];
  for (const [target, event] of targetEvents)
    target?.addEventListener(event, schedule, { passive: true });
  const onClose = () => {
    if (dialog.open) return;
    root?.classList?.remove("sj-modal-open");
    if (frame) host.cancelAnimationFrame(frame);
    frame = 0;
  };
  dialog.addEventListener("close", onClose);
  return {
    update,
    dispose() {
      dialog.removeEventListener?.("close", onClose);
      root?.classList?.remove("sj-modal-open");
      for (const [target, event] of targetEvents)
        target?.removeEventListener(event, schedule);
      if (frame) host.cancelAnimationFrame(frame);
      probe.remove();
    },
  };
}
