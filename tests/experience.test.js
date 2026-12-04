import test from "node:test";
import assert from "node:assert/strict";
import { presetEntries, detectPromptIds, inferRule } from "../src/presets.js";
import {
  importantCandidates,
  datesOn,
  holidaysOn,
  unarchivedRecords,
} from "../src/important-dates.js";
import { summarizeCompleted } from "../src/automatic.js";
import { deliver, filterWorldEntries } from "../src/native-delivery.js";
import { Journal } from "../src/journal.js";
import * as M from "../src/model.js";
const preset = {
  prompts: [
    { identifier: "b", name: "月度总结", content: "连贯记录已发生剧情" },
    {
      identifier: "a",
      name: "楼层摘要",
      content: "使用 <diary>摘要</diary> 输出",
    },
  ],
  prompt_order: [
    {
      character_id: 100001,
      order: [
        { identifier: "a", enabled: true },
        { identifier: "b", enabled: false },
      ],
    },
  ],
  extensions: {
    baibaiToolkit: {
      presetPromptGroups: {
        groups: [{ id: "g", name: "剧情整理", collapsed: true }],
        prompts: { a: { groupId: "g" }, b: { groupId: "g" } },
      },
    },
  },
};
async function fixture() {
  const c = {
    chatId: "isolated",
    characterId: 0,
    characters: [{ name: "测试", avatar: "a" }],
    chat: [
      { mes: "2030-01-01 用户的行动", is_user: true },
      { mes: "2030-01-01 她们重逢并道别。" },
    ],
    chatMetadata: {},
    setExtensionPrompt() {},
    getRequestHeaders: () => ({}),
    saveChat: async () => {},
    getTokenCountAsync: async (t) => t.length,
    getPresetManager: () => ({
      getSelectedPresetName: () => "",
      getCompletionPresetByName: () => null,
    }),
  };
  const j = new Journal(() => c);
  j.readServer = async () => structuredClone(c.chatMetadata[M.KEY]);
  await j.load();
  return { j, c };
}
test("预设遵从原生链接顺序，读取鱼板面分组和折叠状态", () => {
  const rows = presetEntries(preset);
  assert.deepEqual(
    rows.map((x) => x.identifier),
    ["a", "b"],
  );
  assert.equal(rows[0].group, "剧情整理");
  assert.equal(rows[1].enabled, false);
  assert.equal(rows[0].collapsed, true);
  assert.deepEqual(detectPromptIds(rows, "floor"), ["a"]);
  assert.deepEqual(detectPromptIds(rows, "archive"), ["b"]);
  assert.equal(inferRule(rows).tag, "diary");
});
test("摘要格式歧义不猜测、不要求改动预设", () => {
  const original = structuredClone(preset);
  assert.equal(
    inferRule([{ name: "摘要", content: "<one>摘要</one><two>摘要</two>" }]),
    null,
  );
  assert.deepEqual(preset, original);
});
test("读取并修改插件提示词不修改酒馆预设；总结读取专属总结条目", async () => {
  const { j, c } = await fixture();
  c.getPresetManager = () => ({
    getSelectedPresetName: () => "原预设",
    getCompletionPresetByName: () => preset,
  });
  j.hydratePreset();
  assert.equal(j.prompts(), "使用 <diary>摘要</diary> 输出");
  assert.equal(j.prompts("month"), "连贯记录已发生剧情");
  j.db.settings.promptOverrides.floor = "只在插件修改";
  assert.equal(j.prompts(), "只在插件修改");
  assert.equal(preset.prompts[1].content, "使用 <diary>摘要</diary> 输出");
});
test("自动摘要只处理完成的来源及相邻 USER，重载和失败不会自行重试", async () => {
  const { j } = await fixture();
  j.db.settings.summaryMode = "manual";
  let calls = [];
  j.batch = async (a, b) => {
    calls.push([a, b]);
  };
  await summarizeCompleted(j, [j.src[1].id]);
  assert.equal(calls.length, 0);
  j.db.settings.summaryMode = "auto";
  await summarizeCompleted(j, [j.src[1].id]);
  assert.deepEqual(calls, [
    [0, 0],
    [1, 1],
  ]);
  await summarizeCompleted(j, [j.src[1].id]);
  assert.equal(calls.length, 2);
});
test("自动摘要写入通用数据，方式切换不删除已存摘要和原文", async () => {
  const { j, c } = await fixture();
  j.db.settings.summaryMode = "auto";
  j.request = async () => "她们在 2030-01-01 重逢。";
  const before = c.chat.map((x) => x.mes);
  await summarizeCompleted(j, [j.src[1].id]);
  assert.equal(j.db.records.length, 2);
  j.db.settings.summaryMode = "extract";
  await j.extractRange();
  assert.equal(j.db.records.length, 2);
  assert.deepEqual(
    c.chat.map((x) => x.mes),
    before,
  );
});
test("悲伤剧情提出重要日期候选，确认日期跨年显示且归档后不丢失", async () => {
  const { j } = await fixture();
  M.upsert(j.db, j.src[1], "2030-01-01 她们分手，留下遗憾。");
  const r = j.db.records[0];
  assert.equal(importantCandidates(j.db).length, 1);
  j.db.anniversaries.push({
    id: "ann",
    name: "离别",
    date: "2030-01-01",
    repeat: "year",
    sources: [r.id],
    valid: true,
  });
  j.db.archives.push({
    id: "arc",
    period: "2030-01",
    valid: true,
    sources: [{ id: r.id, revision: r.revision }],
    text: "这一月的经历",
  });
  M.reconcile(j.db, j.src);
  assert.equal(datesOn(j.db, "2035-01-01")[0].name, "离别");
  assert.equal(importantCandidates(j.db).length, 0);
  assert.equal(unarchivedRecords(j.db).length, 0);
  assert.equal(j.db.records.length, 1);
});
test("节日按剧情日期计算，公历节日和农历中秋不借用现实年月", () => {
  assert.ok(holidaysOn("2035-01-01").includes("元旦"));
  assert.ok(holidaysOn("2026-09-25").includes("中秋节"));
  assert.deepEqual(holidaysOn("2030"), []);
});
test("世界书注入过滤其他聊天，仅使用当前有效投影，保留原生深度", () => {
  const j = {
    db: { bookId: "now", settings: { deliveryMode: "world", inject: true } },
    worldProjection: {
      storyJournalMemory: true,
      storyJournalBook: "now",
      content: "有效记忆",
      depth: 7,
      role: 0,
    },
  };
  const native = {
    globalLore: [
      { uid: 1, content: "用户内容" },
      { storyJournalMemory: true, storyJournalBook: "old", content: "旧聊天" },
    ],
    chatLore: [],
    characterLore: [],
    personaLore: [],
  };
  filterWorldEntries(j, native);
  assert.deepEqual(native.globalLore, [{ uid: 1, content: "用户内容" }]);
  assert.equal(native.chatLore[0].depth, 7);
  j.db.settings.deliveryMode = "independent";
  filterWorldEntries(j, native);
  assert.equal(native.chatLore.length, 0);
});
test("作者注释通道保留用户文本和原生深度，独立槽不重复注入", async () => {
  const { j, c } = await fixture();
  const slots = [];
  c.setExtensionPrompt = (...args) => slots.push(args);
  c.chatMetadata.note_prompt = "用户自己的注释";
  c.chatMetadata.note_depth = 9;
  j.db.settings.deliveryMode = "note";
  j.preview = { text: "可靠记忆", chosen: [] };
  await deliver(j, j.preview);
  assert.ok(c.chatMetadata.note_prompt.startsWith("用户自己的注释"));
  assert.ok(c.chatMetadata.note_prompt.includes("可靠记忆"));
  assert.equal(c.chatMetadata.note_depth, 9);
  assert.equal(slots.find((x) => x[0] === M.KEY)[1], "");
  j.db.settings.deliveryMode = "independent";
  await deliver(j, j.preview);
  assert.equal(c.chatMetadata.note_prompt, "用户自己的注释");
  assert.equal(slots.at(-1)[1], "可靠记忆");
});

test("折叠摘要只提取正文，避免把 summary 标题当作摘要", () => {
  const entries = [
    {
      name: "摘要规则",
      content: "请输出 <details><summary>摘要</summary>剧情内容</details>",
    },
  ];
  const rule = inferRule(entries, [
    { raw: "<details><summary>摘要</summary>2030-01-01 她回来了。</details>" },
  ]);
  assert.equal(rule.type, "regex");
  assert.equal(
    M.extract("<details><summary>摘要</summary>她回来了。</details>", rule),
    "她回来了。",
  );
});
test("跟随预设切换使用新条目，切回后恢复插件自己的覆盖", async () => {
  const { j, c } = await fixture();
  let name = "A";
  const next = {
    prompts: [
      { identifier: "x", name: "摘要", content: "<memory>新规则</memory>" },
      { identifier: "y", name: "总结", content: "新总结" },
    ],
  };
  c.getPresetManager = () => ({
    getSelectedPresetName: () => name,
    getCompletionPresetByName: (n) => (n === "A" ? preset : next),
  });
  j.hydratePreset();
  j.db.settings.promptOverrides.floor = "A的人工调整";
  name = "B";
  assert.equal(j.prompts(), "<memory>新规则</memory>");
  name = "A";
  assert.equal(j.prompts(), "A的人工调整");
});
test("世界书真正写入恢复包并保留原生深度，人工改文冲突拒绝覆盖", async () => {
  const { j, c } = await fixture();
  M.upsert(j.db, j.src[1], "2030-01-01 她们重逢。");
  j.db.settings.window = 0;
  j.db.settings.deliveryMode = "world";
  j.db.settings.worldName = "用户已有世界书";
  let book = {
    entries: {
      0: { uid: 0, comment: "用户条目", content: "不许改", depth: 3 },
    },
  };
  let writes = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => structuredClone(book),
  });
  c.saveWorldInfo = async (name, data) => {
    assert.equal(name, "用户已有世界书");
    writes++;
    book = structuredClone(data);
  };
  try {
    await j.inject();
    const entry = Object.values(book.entries).find((e) => e.storyJournalMemory);
    assert.ok(entry.content.includes("重逢"));
    assert.equal(entry.disable, true);
    assert.equal(entry.storyJournalData.format, "story-journal");
    assert.equal(entry.storyJournalData.records.length, 1);
    assert.equal(book.entries[0].content, "不许改");
    entry.depth = 8;
    entry.role = 2;
    await j.inject();
    assert.equal(j.worldProjection.depth, 8);
    assert.equal(j.worldProjection.role, 2);
    assert.equal(j.worldProjection.disable, false);
    assert.equal(writes, 1);
    book.entries[entry.uid].content = "用户编辑了专属记忆";
    await assert.rejects(j.inject(), /人工修改/);
    assert.equal(writes, 1);
  } finally {
    globalThis.fetch = previous;
  }
});
test("月度总结也提出有精确日期的负面候选，不把月份虚构成某天", async () => {
  const { j } = await fixture();
  j.db.archives.push({
    id: "month",
    valid: true,
    period: "2030-01",
    text: "2030-01-02 她们离别。这个月又经历失去。",
    sources: [],
  });
  const rows = importantCandidates(j.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].date.value, "2030-01-02");
});

test("条目副本编辑只影响对应插件提示词", async () => {
  const { j, c } = await fixture();
  c.getPresetManager = () => ({
    getSelectedPresetName: () => "A",
    getCompletionPresetByName: () => preset,
  });
  j.hydratePreset();
  j.db.settings.entryOverrides = { a: "插件中的条目副本" };
  assert.equal(j.prompts(), "插件中的条目副本");
  assert.equal(j.prompts("month"), "连贯记录已发生剧情");
  assert.equal(preset.prompts[1].content, "使用 <diary>摘要</diary> 输出");
});

test("当前剧情日期优先采用已校正的有效来源，不从现实时间或失效锚点填补", async () => {
  const { j } = await fixture();
  M.upsert(j.db, j.src[1], "她们重逢");
  const record = j.db.records[0];
  record.date = { value: "2031-05-06", manual: true };
  assert.equal(M.currentStoryDate(j.db, j.src), "2031-05-06");
  record.date.anchorInvalid = true;
  j.src[0].raw = "没有任何日期";
  assert.equal(M.currentStoryDate(j.db, j.src), "");
});

test("切换 API 时不误读遗留的 Chat Completion 提示词", async () => {
  const { j, c } = await fixture();
  c.mainApi = "textgenerationwebui";
  c.chatCompletionSettings = preset;
  c.getPresetManager = () => ({
    getSelectedPresetName: () => "文字补全预设",
    getCompletionPresetByName: () => ({ prompts: [] }),
  });
  assert.deepEqual(j.presetData(), []);
  c.mainApi = "openai";
  assert.equal(j.presetData()[0].identifier, "a");
});
