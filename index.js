import { assessHostHydration, bindHostCacheInvalidation, createChatSwitchGuard } from "./src/host-guards.js";
import { bumpDerivedCacheEpoch } from "./src/derived-cache.js";
import { registerStoryMemoryMacro, unregisterStoryMemoryMacro, registerReadonlySlashCommands, unregisterReadonlySlashCommands } from "./src/host-commands.js";
import { hasActiveChat } from "./src/host-bridge.js";

import { createLazyLoader } from "./src/lazy-loader.js";
import { APP_VERSION } from "./src/version.js";
import { mountAnnotations, unmountAnnotations } from "./src/ui-annotations.js";
import { activeBranchId, KEY } from "./src/model-core.js";

export function subscribe(ctx, name, handler) {
  const type = ctx.eventTypes?.[name], bus = ctx.eventSource;
  if (!type || !bus?.on) return () => {};
  let active = true;
  const callback = (...args) => active && handler(...args);
  bus.on(type, callback);
  return () => {
    active = false;
    (bus.off ?? bus.removeListener)?.call(bus, type, callback);
  };
}

const bindings = new WeakMap();
export function bindAnnotations(j, ctx) {
  if (bindings.has(j)) return bindings.get(j);
  let disposed = false, root, book, epoch, signature, timer;
  function reset() {
    clearTimeout(timer);
    timer = undefined;
    root = book = signature = undefined;
    unmountAnnotations(j);
  }
  function update(force = false) {
    if (disposed) return;
    if (!j.db || j.owner !== j.identity() || !j.hasChat || j.isPluginDisabled()) return reset();
    const chat = document.querySelector("#chat");
    if (!chat) return reset();
    const links = j.db.summaryAttachments ?? [];
    const ids = new Set(links.map(a => a.recordId));
    const next = JSON.stringify([activeBranchId(j.db), links, ids.size ?
      j.db.records.filter(r => ids.has(r.id)).map(r =>
        [r.id,r.revision,r.valid,r.retired,r.contentVersion,r.text]) : []]);
    if (!force && book === j.db && epoch === j.epoch && root === chat && signature === next) return;
    root = chat;
    book = j.db;
    epoch = j.epoch;
    signature = next;
    return mountAnnotations(j, chat).catch(() => {
      if (book === j.db && signature === next) signature = undefined;
    });
  }
  function invalidate() {
    if (disposed) return;
    if (j.identity() !== j.owner || j.isPluginDisabled()) return reset();
    const token = j.epoch;
    // Remove stale text immediately, coalesce the host's edit/render burst.
    reset();
    timer = setTimeout(() => {
      timer = undefined;
      if (token === j.epoch) update(true);
    }, 0);
  }
  const off = [];
  for (const name of ["MESSAGE_SWIPED","MESSAGE_SWIPE_DELETED","MESSAGE_EDITED",
    "MESSAGE_UPDATED","MESSAGE_DELETED","GENERATION_ENDED","GENERATION_STOPPED"])
    off.push(subscribe(ctx, name, invalidate));
  for (const name of ["USER_MESSAGE_RENDERED","CHARACTER_MESSAGE_RENDERED",
    "MORE_MESSAGES_LOADED","CHAT_LOADED","APP_READY"])
    off.push(subscribe(ctx, name, () => {
      // F3 watches inserted floors itself, including history without events.
      if (!globalThis.MutationObserver || name === "CHAT_LOADED") invalidate();
      else if (j.identity() !== j.owner || j.isPluginDisabled()) reset();
      else if (!timer && (root !== document.querySelector("#chat") ||
        book !== j.db || epoch !== j.epoch)) update();
    }));
  const binding = {reset, update, dispose() {
    disposed = true;
    reset();
    off.forEach(remove => remove());
    bindings.delete(j);
  }};
  bindings.set(j, binding);
  return binding;
}

const instance = Symbol.for("storyJournal.entry");
if (globalThis.SillyTavern && !globalThis[instance]) {
  globalThis[instance] = true;
  try {
    await initialize();
  } catch (error) {
    delete globalThis[instance];
    throw error;
  }
}

async function initialize() {
  // Complete host wiring before subscribing. Native filtering remains synchronous.
  const [{ Journal }, { handoff }, { guardNote, refreshAuthorsNote },
    { filterWorldEntries }, { summarizeCompleted }] = await Promise.all([
    import("./src/journal.js"), import("./src/handoff.js"), import("./src/mirrors.js"),
    import("./src/native-delivery.js"), import("./src/automatic.js"),
  ]);
  const getContext = () => SillyTavern.getContext();
  let switching = false, toolsMod = null, toolsEpoch = 0;
  const journal = new Journal(() => {
    const ctx = getContext();
    return switching ? { ...ctx, readOnly: true } : ctx;
  });
  const loader = createLazyLoader({
    importer: () => import("./src/ui.js"),
    getChatEpoch: () => journal.epoch,
  });
  let ui, jump, updateUI, pendingOpenIntent, opening, menuItem;
  const onJump = target => requestOpen(target);
  function resetUI() {
    pendingOpenIntent = opening = jump = updateUI = undefined;
    journal.onAnnotationJump = disposed ? undefined : onJump;
    journal.onUpdate = disposed ? undefined : syncHost;
    if (ui) {
      ui.syncHost = undefined;
      ui.destroy();
      ui = undefined;
    }
  }
  function reportError(error) {
    if (ui?.root.open) {
      ui.error = error.message;
      ui.render();
    } else globalThis.toastr?.error?.(error.message, "今日说法");
    console.error("[Story Journal]", error);
  }
  async function requestOpen(target) {
    if (disposed || switching) return;
    const intent = pendingOpenIntent = { epoch: journal.epoch, target };
    try {
      const result = await loader.load("ui");
      if (pendingOpenIntent !== intent || intent.epoch !== journal.epoch || result.stale) return;
      if (!result.ok) throw result.error;
      if (!ui) {
        ui = new result.mod.JournalUI(journal);
        // JournalUI installs its own callbacks. Keep host sync and intent ordering in front.
        jump = journal.onAnnotationJump;
        updateUI = journal.onUpdate;
        ui.syncHost = syncHost;
        journal.onAnnotationJump = onJump;
        journal.onUpdate = () => {
          syncHost();
          updateUI?.();
        };
      }
      const current = ui;
      if (intent.target) jump(intent.target);
      else {
        // A second event can arrive after import while open() still awaits refresh.
        const flight = opening ??= current.run(() => current.open());
        try { await flight; }
        finally { if (opening === flight) opening = undefined; }
      }
    } catch (error) {
      if (pendingOpenIntent === intent && intent.epoch === journal.epoch) {
        loader.clear("ui");
        if (!ui) resetUI();
        reportError(error);
      }
    } finally {
      if (pendingOpenIntent === intent) pendingOpenIntent = undefined;
    }
  }
  journal.refreshAuthorsNote = tx => refreshAuthorsNote(journal, [
    () => import(new URL("../../floating-prompt/index.js", import.meta.url).href),
    () => import(new URL("../../floating-prompt.js", import.meta.url).href),
    () => import(new URL("../floating-prompt/index.js", import.meta.url).href),
  ], undefined, tx);

  // Mount native SillyTavern inline-drawer aligned with neighboring extensions
  document.querySelector("#sj-drawer")?.remove();
  document.querySelector("#sj-open")?.remove();
  const drawer = document.createElement("div");
  drawer.id = "sj-drawer";
  drawer.className = "inline-drawer";

  const drawerHeader = document.createElement("div");
  drawerHeader.id = "sj-open";
  drawerHeader.className = "inline-drawer-toggle inline-drawer-header";
  drawerHeader.title = "今日说法 · 点击展开快捷入口与版本信息";
  const drawerTitle = document.createElement("b");
  drawerTitle.textContent = "今日说法";
  const drawerIcon = document.createElement("div");
  drawerIcon.className = "inline-drawer-icon fa-solid fa-circle-chevron-down down";
  drawerHeader.append(drawerTitle, drawerIcon);

  const drawerContent = document.createElement("div");
  drawerContent.className = "inline-drawer-content";
  const drawerPanel = document.createElement("div");
  drawerPanel.className = "sj-drawer-panel";

  const drawerRow = document.createElement("div");
  drawerRow.className = "sj-drawer-row";
  const openBookBtn = document.createElement("button");
  openBookBtn.id = "sj-open-book";
  openBookBtn.type = "button";
  openBookBtn.className = "menu_button";
  openBookBtn.textContent = "打开今日说法";
  openBookBtn.title = "打开当前剧情存档的时间线手账";
  openBookBtn.onclick = () => requestOpen();
  const versionTag = document.createElement("small");
  versionTag.className = "sj-drawer-version";
  versionTag.textContent = `v${APP_VERSION}`;
  drawerRow.append(openBookBtn, versionTag);

  const quickToggleLabel = document.createElement("label");
  quickToggleLabel.className = "checkbox_label sj-drawer-quick-toggle";
  quickToggleLabel.title =
    "勾选即启用今日说法；取消勾选暂停摘要、总结与上下文注入";
  const quickEnabledInput = document.createElement("input");
  quickEnabledInput.id = "sj-quick-enabled";
  quickEnabledInput.type = "checkbox";
  const quickToggleText = document.createElement("span");
  quickToggleText.textContent = "启用今日说法（勾选即启用）";
  quickToggleLabel.append(quickEnabledInput, quickToggleText);
  quickEnabledInput.onchange = async () => {
    const epoch = journal.epoch;
    try {
      await journal.setPluginEnabled(quickEnabledInput.checked);
    } catch (error) {
      if (!disposed && epoch === journal.epoch) reportError(error);
    } finally {
      if (!disposed && epoch === journal.epoch) syncHost();
    }
  };

  drawerPanel.append(drawerRow, quickToggleLabel);
  drawerContent.append(drawerPanel);
  drawer.append(drawerHeader, drawerContent);
  (
    document.querySelector("#extensions_settings2") ??
    document.querySelector("#extensions_settings") ??
    document.body
  ).append(drawer);

  // Optional chat-bar extensions menu shortcut (inspired by quick-access conventions)
  const extMenu = document.querySelector("#extensionsMenu");
  if (extMenu) {
    document.querySelector("#sj-ext-menu-item")?.remove();
    menuItem = document.createElement("div");
    menuItem.id = "sj-ext-menu-item";
    menuItem.className = "list-group-item flex-container flexGap5";
    const menuIcon = document.createElement("div");
    menuIcon.className = "fa-solid fa-book-open extensionsMenuExtensionButton";
    const menuText = document.createElement("span");
    menuText.textContent = "今日说法";
    menuItem.append(menuIcon, menuText);
    menuItem.onclick = () => requestOpen();
    extMenu.append(menuItem);
  }

  const syncDrawerControls = () => {
    quickEnabledInput.checked = !!journal.isPluginEnabled?.();
  };
  const ctx = getContext();
  const annotations = bindAnnotations(journal, ctx);
  let disposed = false;
  let loadId = 0;
  const removers = [];
  removers.push(bindHostCacheInvalidation(ctx, (name) => {
    if (journal.db) bumpDerivedCacheEpoch(journal.db, name);
  }));
  function syncHost() {
    syncDrawerControls();
    annotations.update();
    const want = !disposed && !switching && journal.hasChat !== false && !journal.isPluginDisabled?.() &&
      journal.db?.settings?.enableReadonlyTools === true;
    if (!want) {
      ++toolsEpoch;
      toolsMod?.unregisterReadonlyTools?.(getContext);
      return;
    }
    const token = ++toolsEpoch;
    const apply = mod => {
      toolsMod = mod;
      if (disposed || switching || token !== toolsEpoch || journal.isPluginDisabled?.() ||
          journal.db?.settings?.enableReadonlyTools !== true) {
        mod.unregisterReadonlyTools?.(getContext);
        return;
      }
      mod.registerReadonlyTools?.(getContext, () => journal);
    };
    if (toolsMod) apply(toolsMod);
    else import("./src/host-tools.js").then(apply).catch(() => {});
  }
  resetUI();
  const listen = (name, fn) => {
    removers.push(subscribe(ctx, name, async (...args) => {
      const epoch = journal.epoch;
      const change = loadId;
      try {
        await fn(...args);
      } catch (e) {
        if (disposed || e.nativeStale || (name === "CHAT_CHANGED" ? loadId !== change + 1 : epoch !== journal.epoch)) return;
        if (e.nativeCleanup) syncHost();
        reportError(e);
      }
    }));
  };
  let scheduled = null;
  const sync = () => {
    if (disposed || switching) return;
    clearTimeout(scheduled);
    const epoch = journal.epoch;
    scheduled = setTimeout(async () => {
      if (
        disposed || journal.identity() !== journal.owner || epoch !== journal.epoch ||
        journal.isPluginDisabled() ||
        journal.busy ||
        journal._summarizing ||
        journal.isMainGenerating() ||
        !hasActiveChat(getContext())
      )
        return;
      try {
        await journal.refresh();
        if (disposed || epoch !== journal.epoch) return;
        if (journal.db.settings.summaryMode === "extract")
          await journal.extractRange(0, journal.src.length - 1, { silent: true });
        else {
          await journal.save();
          if (disposed || epoch !== journal.epoch) return;
          await journal.hide();
          if (disposed || epoch !== journal.epoch) return;
          await journal.inject();
        }

        if (disposed || epoch !== journal.epoch) return;
        annotations.update();
        ui?.notifyDates();
        if (ui?.root.open) ui.render();
      } catch (e) {
        if (disposed || epoch !== journal.epoch) return;
        reportError(e);
      }
    }, 300);
  };
  const switchGuard = createChatSwitchGuard({
    getContext,
    async onHydrated(ctx, _epoch, current) {
      if (disposed || !current()) return;
      await journal.load();
      if (disposed || !current()) return;
      const live = getContext();
      if (!assessHostHydration(live, ctx.chatId).ready || journal.identity(live) !== journal.owner ||
          live.chat !== ctx.chat || live.chatMetadata !== ctx.chatMetadata) return;
      switching = false;
      syncHost();
      if (ui?.root.open) ui.render();
    },
  });
  listen("CHAT_CHANGED", async chatId => {
    const hadSplit = journal.db?.settings?.cacheSplitMode === true || Boolean(journal.preview?.cacheSplit);
    ++loadId;
    ++toolsEpoch;
    toolsMod?.unregisterReadonlyTools?.(getContext);
    switching = true;
    ++journal.epoch;
    resetUI();
    if (journal.db) bumpDerivedCacheEpoch(journal.db, "CHAT_CHANGED");
    journal.hasChat = false;
    journal.preview = null;
    journal.registration = journal.verifiedKey = null;
    annotations.reset();
    clearTimeout(scheduled);
    completedIds.clear();
    normalGeneration = false;
    journal.generation = false;
    journal.generationStartedAt = 0;
    try { getContext().setExtensionPrompt?.(KEY, "", 1, 0); } catch {}
    if (hadSplit) {
      try { getContext().setExtensionPrompt?.("storyJournal_z_recall", "", 1, 0); } catch {}
    }
    await switchGuard.switchChat(chatId);
  });
  for (const name of [
    "MESSAGE_SENT",
    "MESSAGE_EDITED",
    "MESSAGE_UPDATED",
    "MESSAGE_DELETED",
    "MESSAGE_SWIPED",
  ])
    listen(name, () => {
      if (name === "MESSAGE_SWIPED") journal._pendingSecretReason = "swiped";
      else if (name === "MESSAGE_DELETED") journal._pendingSecretReason = "deleted";
      else if (name === "MESSAGE_EDITED" || name === "MESSAGE_UPDATED") journal._pendingSecretReason = "edited";
      sync();
    });
  let completedIds = new Set(),
    normalGeneration = false;
  listen("MESSAGE_RECEIVED", async (index) => {
    if (journal.isPluginDisabled() || journal._summarizing) return;
    const epoch = journal.epoch;
    await journal.refresh();
    if (disposed || epoch !== journal.epoch) return;
    const source = journal.src.find((x) => x.index === index);
    if (source && normalGeneration) completedIds.add(source.id);
    sync();
  });
  listen("GENERATION_STARTED", (type, params, dryRun) => {
    // Ignore when plugin is disabled, dry-runs, quiet prompts, and busy plugin tasks
    if (journal.isPluginDisabled() || dryRun || type === "quiet" || journal.busy || journal._summarizing)
      return;
    journal.generation = true;
    journal.generationStartedAt = Date.now();
    // Only normal responses advance the sliding window; swipe/regenerate/continue rolls are isolated.
    normalGeneration = type === "normal" || type === undefined;
    completedIds.clear();
    if (ui?.root.open && ui.view === "tasks") ui.render();
  });
  listen("GENERATION_ENDED", async () => {
    if (journal._summarizing) return;
    journal.generation = false;
    journal.generationStartedAt = 0;
    const ids = [...completedIds];
    completedIds.clear();
    const wasNormal = normalGeneration;
    normalGeneration = false;
    if (journal.isPluginDisabled()) return;
    if (wasNormal && ids.length) {
      const epoch = journal.epoch;
      await summarizeCompleted(journal, ids);
      if (disposed || epoch !== journal.epoch) return;
    }
    sync();
    if (ui?.root.open) ui.render();
  });
  listen("GENERATION_STOPPED", () => {
    if (journal._summarizing) return;
    completedIds.clear();
    normalGeneration = false;
    journal.generation = false;
    journal.generationStartedAt = 0;
    if (journal.isPluginDisabled()) return;
    sync();
    if (ui?.root.open) ui.render();
  });
  listen("GENERATION_AFTER_COMMANDS", async (type, params, dryRun) => {
    if (journal._summarizing) return;
    if (journal.isPluginDisabled()) {
      journal.suppressNative = true;
      if (!dryRun && journal.hasChat && !journal.isReadOnly()) await journal.inject();
      return;
    }
    journal.suppressNative =
      ["quiet", "impersonate"].includes(type) || journal.busy;
    if (journal.suppressNative || dryRun) return;
    const epoch = journal.epoch;
    await guardNote(journal);
    if (disposed || epoch !== journal.epoch) return;
    await journal.inject();
  });
  listen("WORLDINFO_ENTRIES_LOADED", (data) => filterWorldEntries(journal, data));
  let chunkCutHandler = null;
  listen("GENERATE_BEFORE_COMBINE_PROMPTS", async (payload) => {
    if (journal.isPluginDisabled() || journal.db?.settings?.chunkCutEnabled !== true) return;
    if (!chunkCutHandler) {
      const mod = await import("./src/chunk-cut-hook.js");
      chunkCutHandler = mod.createChunkCutHandler({
        getSettings: () => journal.db?.settings,
        getWatermark: () => journal.preview?.cacheSplit?.watermark,
        probeCachingDepth: () => {
          const c = getContext();
          const d = c?.chatCompletionSettings?.claude_caching_at_depth ?? c?.oai_settings?.cachingAtDepth ?? -1;
          return Number.isSafeInteger(Number(d)) ? Number(d) : -1;
        },
      });
    }
    await chunkCutHandler(payload);
  });
  try {
    await journal.load();
    if (!loadId) {
      syncHost();
      if (hasActiveChat(getContext()) && !journal.isPluginDisabled()) await journal.inject();
    }
  } catch (error) {
    if (!error.nativeCleanup) {
      destroy();
      throw error;
    }
    syncHost();
    globalThis.toastr?.error?.(error.message, "今日说法");
  }

  registerStoryMemoryMacro(getContext, () => journal);
  registerReadonlySlashCommands(getContext, () => journal);

  globalThis.storyJournalHandoff = (chat, contextSize, abort, type) =>
    handoff(journal, chat, contextSize, type, typeof abort === "boolean" ? { dryRun: abort } : {});

  journal.regexScripts = async () => {
    const { getRegexScripts } = await import(
      new URL("../../regex/engine.js", import.meta.url)
    );
    return getRegexScripts({ allowedOnly: false });
  };
  journal.navigate = async (index) => {
    const api = await import(new URL("../../../../script.js", import.meta.url));
    const first = api.getFirstDisplayedMessageId();
    if (index < first) await api.showMoreMessages(first - index);
  };
  listen("CHAT_COMPLETION_PROMPT_READY", (data) => {
    if (
      journal.isPluginDisabled() ||
      data.dryRun ||
      journal.busy ||
      journal._summarizing ||
      !journal.preview?.text
    )
      return;
    const needle = journal.preview.text.trim();
    journal.preview.requestBuild = {
      stage: "酒馆 Chat Completion 请求构建事件，非网络发送回执",
      memoryFound: data.chat.some(
        (m) => typeof m.content === "string" && m.content.includes(needle),
      ),
      roles: data.chat.map((m) => m.role),
    };
  });


  function onVisibilityChange() {
    if (document.visibilityState === "visible") {
      journal.reconcileOnResume().catch(() => {});
    }
  }
  function onPageShow(event) {
    if (event.persisted) journal.reconcileOnResume().catch(() => {});
  }
  document.addEventListener?.("visibilitychange", onVisibilityChange);
  globalThis.addEventListener?.("pageshow", onPageShow);

  function destroy() {
    if (disposed) return;
    disposed = true;
    clearTimeout(scheduled);
    removers.forEach(remove => remove());
    annotations.dispose();
    resetUI();
    loader.clear();
    openBookBtn.onclick = quickEnabledInput.onchange = null;
    if (menuItem) menuItem.onclick = null;
    drawer.remove();
    menuItem?.remove();
    ++toolsEpoch;
    chunkCutHandler = null;
    toolsMod?.unregisterReadonlyTools?.(getContext);
    unregisterReadonlySlashCommands(getContext);
    unregisterStoryMemoryMacro(getContext);
    delete globalThis.storyJournalHandoff;
    document.removeEventListener?.("visibilitychange", onVisibilityChange);
    globalThis.removeEventListener?.("pageshow", onPageShow);
    globalThis.removeEventListener?.("pagehide", pageHide);
    journal.destroyCrossTab?.();
    delete globalThis[instance];
  }
  function pageHide(event) {
    if (!event.persisted) destroy();
  }
  globalThis.addEventListener?.("pagehide", pageHide);
  globalThis[instance] = {destroy};
}
