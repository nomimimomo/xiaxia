function byId(doc, id) {
  return doc?.getElementById?.(id) ?? doc?.querySelector?.("#" + id);
}

export function resolveOpenedWorldName(doc, worldNames = []) {
  const raw = String(byId(doc, "world_editor_select")?.value ?? "");
  if (!raw) return null;
  return /^\d+$/.test(raw) ? worldNames?.[Number(raw)] ?? raw : raw;
}

export function createWorldEditorHostHooks({ doc, getContext, loadWorldModule, onFlushDeferred }) {
  const pending = new Map();
  let timer = null;
  function isEditorShowingWorld(name) {
    const ctx = getContext?.();
    return !!name && resolveOpenedWorldName(doc, ctx?.worldNames ?? ctx?.world_names) === name;
  }
  function isEditorFocusedOnWorld(name) {
    const el = doc?.activeElement;
    if (!el || !isEditorShowingWorld(name)) return false;
    const editable = el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName);
    return Boolean(editable && ["world_popup_entries_list", "world_popup"].some(id =>
      byId(doc, id)?.contains?.(el) || el.closest?.("#" + id)));
  }
  function deferDelta(name, deltaMap) {
    if (!pending.size) {
      doc?.addEventListener?.("focusout", scheduleFlush);
      doc?.addEventListener?.("change", scheduleFlush);
    }
    const merged = pending.get(name) ?? new Map();
    for (const [key, value] of deltaMap) merged.set(key, value);
    pending.set(name, merged);
  }
  function cancelDeferred(name) {
    if (pending.delete(name) && !pending.size) {
      doc?.removeEventListener?.("focusout", scheduleFlush);
      doc?.removeEventListener?.("change", scheduleFlush);
    }
  }
  function scheduleFlush() {
    if (timer !== null || !pending.size) return;
    timer = setTimeout(() => {
      timer = null;
      for (const [name, delta] of [...pending]) {
        if (isEditorFocusedOnWorld(name)) continue;
        cancelDeferred(name);
        onFlushDeferred?.(name, delta);
      }
    }, 0);
  }
  async function safeReloadEditor(name) {
    const wasShowing = isEditorShowingWorld(name);
    for (const [source, load] of [["context", getContext], ["module", loadWorldModule]]) {
      try {
        const host = source === "context" ? load?.() : await load?.();
        if (wasShowing && !isEditorShowingWorld(name)) return "event_only_fallback";
        if (isEditorFocusedOnWorld(name)) return "deferred_editor_focused";
        if (typeof host?.reloadEditor === "function" && await host.reloadEditor(name, false) !== false)
          return source;
      } catch { /* Older hosts may lack the editor API. */ }
    }
    return "event_only_fallback";
  }
  return { isEditorShowingWorld, isEditorFocusedOnWorld, deferDelta,
    cancelDeferred, onEditorFocusOut: scheduleFlush, onEditorWorldSwitch: scheduleFlush,
    safeReloadEditor, reloadEditor: safeReloadEditor };
}
