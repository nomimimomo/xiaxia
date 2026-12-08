import { summarizeCompleted } from "./src/automatic.js";
import { filterWorldEntries } from "./src/native-delivery.js";
import { guardNote } from "./src/mirrors.js";
import { currentStoryDate } from "./src/model.js";
import { hasActiveChat } from "./src/host-bridge.js";
import { handoff } from "./src/handoff.js";
import { Journal } from "./src/journal.js";
import { JournalUI } from "./src/ui.js";
const getContext = () => SillyTavern.getContext();
const journal = new Journal(getContext);
const ui = new JournalUI(journal);
const button = document.createElement("button");
button.id = "sj-open";
button.className = "menu_button";
button.textContent = "往事手账";
button.title = "打开当前剧情存档的时间线手账";
button.onclick = () => ui.run(() => ui.open());
(
  document.querySelector("#extensions_settings2") ??
  document.querySelector("#extensions_settings") ??
  document.body
).append(button);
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
  if (hasActiveChat(getContext())) {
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
  if (journal.isPluginDisabled()) return;
  await journal.refresh();
  const source = journal.src.find((x) => x.index === index);
  if (source && normalGeneration) completedIds.add(source.id);
  sync();
});
listen("GENERATION_STARTED", (type, params, dryRun) => {
  // Ignore when plugin is disabled, dry-runs, quiet prompts, and busy plugin tasks
  if (journal.isPluginDisabled() || dryRun || type === "quiet" || journal.busy)
    return;
  journal.generation = true;
  journal.generationStartedAt = Date.now();
  // Only normal responses advance the sliding window; swipe/regenerate/continue rolls are isolated.
  normalGeneration = type === "normal" || type === undefined;
  completedIds.clear();
  if (ui.root.open && ui.view === "tasks") ui.render();
});
listen("GENERATION_ENDED", async () => {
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
  completedIds.clear();
  normalGeneration = false;
  journal.generation = false;
  journal.generationStartedAt = 0;
  if (journal.isPluginDisabled()) return;
  sync();
  if (ui.root.open) ui.render();
});
listen("GENERATION_AFTER_COMMANDS", async (type, params, dryRun) => {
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
if (hasActiveChat(getContext())) await journal.inject();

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
  if (data.dryRun || journal.busy || !journal.preview?.text) return;
  const needle = journal.preview.text.trim();
  journal.preview.requestBuild = {
    stage: "酒馆 Chat Completion 请求构建事件，非网络发送回执",
    memoryFound: data.chat.some(
      (m) => typeof m.content === "string" && m.content.includes(needle),
    ),
    roles: data.chat.map((m) => m.role),
  };
});

journal.refreshAuthorsNote = async () => {
  const native = await import(
    new URL("../../../authors-note.js", import.meta.url)
  );
  native.setFloatingPrompt();
};
