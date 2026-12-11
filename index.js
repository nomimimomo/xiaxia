import { summarizeCompleted } from "./src/automatic.js";
import { filterWorldEntries } from "./src/native-delivery.js";
import { guardNote, refreshAuthorsNote } from "./src/mirrors.js";
import { currentStoryDate } from "./src/model.js";
import { hasActiveChat } from "./src/host-bridge.js";
import { handoff } from "./src/handoff.js";
import { Journal } from "./src/journal.js";
import { JournalUI } from "./src/ui.js";
import { APP_VERSION } from "./src/version.js";
const getContext = () => SillyTavern.getContext();
const journal = new Journal(getContext);
const ui = new JournalUI(journal);
journal.refreshAuthorsNote = () => refreshAuthorsNote(journal, [
  new URL("../../floating-prompt/index.js", import.meta.url),
  new URL("../../floating-prompt.js", import.meta.url),
  new URL("../floating-prompt/index.js", import.meta.url),
]);

// Mount native SillyTavern inline-drawer aligned with neighboring extensions
document.querySelector("#sj-drawer")?.remove();
document.querySelector("#sj-open")?.remove();
const drawer = document.createElement("div");
drawer.id = "sj-drawer";
drawer.className = "inline-drawer";

const drawerHeader = document.createElement("div");
drawerHeader.id = "sj-open";
drawerHeader.className = "inline-drawer-toggle inline-drawer-header";
drawerHeader.title = "往事手账 · 点击展开快捷入口与版本信息";
const drawerTitle = document.createElement("b");
drawerTitle.textContent = "往事手账";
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
openBookBtn.textContent = "打开往事手账";
openBookBtn.title = "打开当前剧情存档的时间线手账";
openBookBtn.onclick = () => ui.run(() => ui.open());
const versionTag = document.createElement("small");
versionTag.className = "sj-drawer-version";
versionTag.textContent = `v${APP_VERSION}`;
drawerRow.append(openBookBtn, versionTag);

const quickToggleLabel = document.createElement("label");
quickToggleLabel.className = "checkbox_label sj-drawer-quick-toggle";
quickToggleLabel.title =
  "勾选即启用往事手账；取消勾选暂停摘要、总结与上下文注入";
const quickEnabledInput = document.createElement("input");
quickEnabledInput.id = "sj-quick-enabled";
quickEnabledInput.type = "checkbox";
const quickToggleText = document.createElement("span");
quickToggleText.textContent = "启用往事手账（勾选即启用）";
quickToggleLabel.append(quickEnabledInput, quickToggleText);
quickEnabledInput.onchange = () => {
  ui.run(async () => {
    await journal.setPluginEnabled(quickEnabledInput.checked);
    syncDrawerControls();
  });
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
  const menuItem = document.createElement("div");
  menuItem.id = "sj-ext-menu-item";
  menuItem.className = "list-group-item flex-container flexGap5";
  const menuIcon = document.createElement("div");
  menuIcon.className = "fa-solid fa-book-open extensionsMenuExtensionButton";
  const menuText = document.createElement("span");
  menuText.textContent = "往事手账";
  menuItem.append(menuIcon, menuText);
  menuItem.onclick = () => ui.run(() => ui.open());
  extMenu.append(menuItem);
}

const syncDrawerControls = () => {
  quickEnabledInput.checked = !!journal.isPluginEnabled?.();
};
const prevOnUpdate = journal.onUpdate;
journal.onUpdate = () => {
  syncDrawerControls();
  prevOnUpdate?.();
};
const ctx = getContext();
const listen = (name, fn) => {
  const type = ctx.eventTypes[name];
  if (type)
    ctx.eventSource.on(type, async (...args) => {
      try {
        await fn(...args);
      } catch (e) {
        ui.error = e.message;
        if (ui.root.open) ui.render();
        console.error("[Story Journal]", e);
      }
    });
};
let scheduled = null;
const sync = () => {
  clearTimeout(scheduled);
  const epoch = journal.epoch;
  scheduled = setTimeout(async () => {
    if (
      epoch !== journal.epoch ||
      journal.isPluginDisabled() ||
      journal.busy ||
      journal._summarizing ||
      journal.isMainGenerating() ||
      !hasActiveChat(getContext())
    )
      return;
    try {
      await journal.refresh();
      if (journal.db.settings.summaryMode === "extract")
        await journal.extractRange(0, journal.src.length - 1, { silent: true });
      else {
        await journal.save();
        await journal.hide();
        await journal.inject();
      }

      ui.notifyDates();
      if (ui.root.open) ui.render();
    } catch (e) {
      ui.error = e.message;
      if (ui.root.open) ui.render();
    }
  }, 300);
};
listen("CHAT_CHANGED", async () => {
  clearTimeout(scheduled);
  completedIds.clear();
  normalGeneration = false;
  journal.generation = false;
  journal.generationStartedAt = 0;
  await journal.load();
  syncDrawerControls();
  if (hasActiveChat(getContext()) && !journal.isPluginDisabled()) {
    await journal.inject();
    sync();
  }
  if (ui.root.open) ui.render();
});
for (const name of [
  "MESSAGE_SENT",
  "MESSAGE_EDITED",
  "MESSAGE_UPDATED",
  "MESSAGE_DELETED",
  "MESSAGE_SWIPED",
])
  listen(name, sync);
let completedIds = new Set(),
  normalGeneration = false;
listen("MESSAGE_RECEIVED", async (index) => {
  if (journal.isPluginDisabled() || journal._summarizing) return;
  await journal.refresh();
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
  if (ui.root.open && ui.view === "tasks") ui.render();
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
    await summarizeCompleted(journal, ids);
  }
  sync();
  if (ui.root.open) ui.render();
});
listen("GENERATION_STOPPED", () => {
  if (journal._summarizing) return;
  completedIds.clear();
  normalGeneration = false;
  journal.generation = false;
  journal.generationStartedAt = 0;
  if (journal.isPluginDisabled()) return;
  sync();
  if (ui.root.open) ui.render();
});
listen("GENERATION_AFTER_COMMANDS", async (type, params, dryRun) => {
  if (journal._summarizing) return;
  if (journal.isPluginDisabled()) {
    journal.suppressNative = true;
    return;
  }
  journal.suppressNative =
    ["quiet", "impersonate"].includes(type) || journal.busy;
  if (journal.suppressNative || dryRun) return;
  await guardNote(journal);
  await journal.inject();
});
listen("WORLDINFO_ENTRIES_LOADED", (data) => filterWorldEntries(journal, data));
await journal.load();
syncDrawerControls();
if (hasActiveChat(getContext()) && !journal.isPluginDisabled())
  await journal.inject();

ctx.registerMacro("story_memory", () =>
  !journal.isPluginDisabled() &&
  journal.db?.settings.inject &&
  journal.db.settings.injectMode === "macro" &&
  journal.identity() === journal.owner
    ? (journal.preview?.text ?? "")
    : "",
);

globalThis.storyJournalHandoff = (chat, contextSize, abort, type) =>
  handoff(journal, chat, contextSize, type);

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

