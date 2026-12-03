import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../src/model.js";
import { Journal } from "../src/journal.js";
const fixture = async (n = 4) => {
  const chat = Array.from({ length: n }, (_, i) => ({
    mes: `2032年4月${i + 1}日，故事${i}<summary>第${i}段剧情。</summary>`,
    is_user: i % 2 === 0,
  }));
  const src = await M.sources(chat),
    db = M.fresh("a");
  return { chat, src, db };
};
test("稳定身份，删除中间消息不发生编号错绑", async () => {
  const { chat, src, db } = await fixture();
  src.forEach((s) => M.upsert(db, s, "记忆"));
  chat.splice(1, 1);
  const now = await M.sources(chat);
  M.reconcile(db, now);
  assert.equal(db.records[1].valid, false);
  assert.equal(db.records[2].index, 1);
  assert.equal(db.records[2].sourceId, src[2].id);
});
test("Swipe 恢复原文时找回原摘要，编辑版本失效", async () => {
  const { chat, src, db } = await fixture(1);
  M.upsert(db, src[0], "旧摘要");
  chat[0].mes = "另一版";
  M.reconcile(db, await M.sources(chat));
  assert.equal(db.records[0].valid, false);
  chat[0].mes = src[0].raw;
  M.reconcile(db, await M.sources(chat));
  assert.equal(db.records[0].valid, true);
});
test("标签、标记、自定义正则捕获与多摘要校验", () => {
  assert.equal(
    M.extract("<summary>叙事</summary>", M.defaults.rules.default),
    "叙事",
  );
  assert.equal(
    M.extract("[本轮]内容[/本轮]", {
      type: "markers",
      start: "[本轮]",
      end: "[/本轮]",
      group: 1,
    }),
    "内容",
  );
  assert.equal(
    M.extract("记忆=正文", {
      type: "regex",
      pattern: "记忆=(.*)",
      flags: "",
      group: 1,
    }),
    "正文",
  );
  assert.throws(() =>
    M.extract(
      "<summary>a</summary><summary>b</summary>",
      M.defaults.rules.default,
    ),
  );
  assert.throws(() => M.extract("<summary>未完成", M.defaults.rules.default));
});
test("正文清洗保留 USER 行为并排除辅助标签", () => {
  assert.equal(
    M.clean("<think>思考</think>我离开了。", M.defaults),
    "我离开了。",
  );
});
test("日期精度、冲突、无锚点不推算", () => {
  assert.equal(M.dateInfo("2027年4月3日").value, "2027-04-03");
  assert.equal(M.dateInfo("2027年春季").precision, "season");
  assert.equal(M.dateInfo("三年前").precision, "unknown");
  assert.equal(M.dateInfo("三年前", "2030-04-03").value, "2027");
  assert.equal(M.dateInfo("2027年2月30日").value, "");
  assert.equal(M.dateInfo("2030年回忆2026年").conflict, true);
});
test("批量缺失、重复、未知 ID 不污染成功记录", () => {
  const r = M.validateBatch(
    '[{"id":"a","text":"甲"},{"id":"b","text":"乙"},{"id":"b","text":"重复"},{"id":"unknown","text":"未知"}]',
    [{ id: "a" }, { id: "b" }, { id: "c" }],
  );
  assert.deepEqual(
    r.good.map((x) => x.id),
    ["a"],
  );
  assert.deepEqual(r.errors, ["b", "c"]);
  assert.deepEqual(r.unknown, ["unknown"]);
});
test("人工编辑摘要不被提取覆盖", async () => {
  const { src, db } = await fixture(1);
  const r = M.upsert(db, src[0], "人工", { manual: true });
  assert.equal(M.upsert(db, src[0], "自动"), false);
  assert.equal(r.text, "人工");
});
test("来源改变联动失效归档、事件与纪念日", async () => {
  const { chat, src, db } = await fixture(1);
  const r = M.upsert(db, src[0], "记忆");
  db.archives.push({ id: "a", sources: [{ id: r.id, revision: r.revision }] });
  db.events.push({ id: "e", sources: [r.id] });
  db.anniversaries.push({ id: "d", eventId: "e" });
  chat.pop();
  M.reconcile(db, await M.sources(chat));
  assert.equal(db.archives[0].valid, false);
  assert.equal(db.events[0].valid, false);
  assert.equal(db.anniversaries[0].valid, false);
});
test("意义关联保护普通细节，日常有归档才可退出", async () => {
  const { src, db } = await fixture(2);
  src.forEach((s) => M.upsert(db, s, "细节"));
  db.archives.push({
    id: "a",
    valid: true,
    sources: db.records.map((r) => ({ id: r.id, revision: r.revision })),
  });
  db.events.push({
    id: "e",
    sources: [db.records[0].id],
    importance: 4,
    valid: true,
  });
  const p = M.metabolism(db, "2040-01");
  assert.equal(p[0].action, "keep");
  assert.equal(p[1].action, "retire");
  M.retire(db, p);
  assert.equal(db.records[1].text, "");
  assert.equal(M.upsert(db, src[1], "不应复活"), false);
  assert.equal(db.undo.length, 1);
});
test("导入历史隔离、关联保留、重复导入幂等", async () => {
  const { src, db } = await fixture(1);
  const r = M.upsert(db, src[0], "往事");
  db.events.push({ id: "e", text: "事件", sources: [r.id], valid: true });
  db.anniversaries.push({
    id: "d",
    name: "生日",
    date: "2032-04-01",
    eventId: "e",
    valid: true,
  });
  const pack = M.exportBook(db),
    target = M.fresh("new");
  M.importBook(target, pack);
  M.importBook(target, pack);
  assert.equal(target.records.length, 1);
  assert.equal(target.records[0].imported, true);
  assert.equal(target.events[0].sources[0], target.records[0].id);
  assert.equal(target.anniversaries[0].eventId, target.events[0].id);
  M.reconcile(target, []);
  assert.equal(target.records[0].valid, true);
});
test("严格预算、近期正文与层级覆盖去重", async () => {
  const { src, db } = await fixture(8);
  src.forEach((s) => M.upsert(db, s, "剧情摘要"));
  db.settings.window = 2;
  db.settings.budget = 100;
  db.settings.monthAge = 0;
  const rs = db.records.slice(0, 3);
  db.archives.push({
    id: "archive",
    period: "2032-04",
    text: "月份整理",
    valid: true,
    sources: rs.map((r) => ({ id: r.id, revision: r.revision })),
  });
  const p = await M.selection(db, src, (t) => t.length);
  assert.ok(p.tokens <= 100);
  assert.ok(p.chosen.includes("archive"));
  assert.ok(!p.chosen.includes(rs[0].id));
  assert.ok(!p.chosen.includes(db.records.at(-1).id));
});
test("2000 楼身份、提取、序列化与回退", async () => {
  const { chat, src, db } = await fixture(2000);
  src.forEach((s) =>
    M.upsert(db, s, M.extract(s.raw, M.defaults.rules.default)),
  );
  assert.equal(db.records.length, 2000);
  chat.splice(1200);
  M.reconcile(db, await M.sources(chat));
  assert.equal(db.records.filter((x) => x.valid).length, 1200);
  assert.ok(JSON.stringify(db).length < 4_000_000);
});
function mock() {
  const c = {
    chatId: "chat",
    characterId: 0,
    groupId: null,
    characters: [{ name: "角色", avatar: "a.png" }],
    chat: [{ mes: "2030年1月1日 <summary>剧情</summary>" }],
    chatMetadata: {},
    setExtensionPrompt() {},
    getTokenCountAsync: async (t) => t.length,
    getRequestHeaders: () => ({}),
    getPresetManager: () => ({ getSelectedPresetName: () => "" }),
    saveChat: async () => {},
  };
  const j = new Journal(() => c);
  j.readServer = async () => structuredClone(c.chatMetadata[M.KEY]);
  return { j, c };
}
test("保存失败不隐藏正文", async () => {
  const { j, c } = mock();
  await j.load();
  j.db.settings.autoHide = true;
  j.db.settings.window = 0;
  j.readServer = async () => null;
  await assert.rejects(() => j.extractRange());
  assert.equal(c.chat[0].is_system, undefined);
});
test("读回成功才隐藏，失效只恢复插件负责的隐藏", async () => {
  globalThis.document = { querySelector: () => null };
  const { j, c } = mock();
  await j.load();
  j.db.settings.autoHide = true;
  j.db.settings.window = 0;
  await j.extractRange();
  assert.equal(c.chat[0].is_system, true);
  assert.equal(c.chat[0].extra.storyJournalHidden, true);
  c.chat[0].mes = "变化";
  await j.refresh();
  await j.save();
  await j.hide();
  assert.equal(c.chat[0].is_system, false);
  c.chat[0].is_system = true;
  await j.hide();
  assert.equal(c.chat[0].is_system, true);
});
test("异步摘要返回前切换存档不会提交到新聊天", async () => {
  const { j, c } = mock();
  await j.load();
  let release;
  j.request = () => new Promise((r) => (release = r));
  const task = j.batch();
  while (!release) await new Promise((r) => setTimeout(r, 1));
  c.chatId = "other";
  c.chatMetadata = {};
  c.chat = [];
  await j.load();
  release("[]");
  await assert.rejects(() => task);
  assert.equal(j.db.records.length, 0);
  assert.equal(c.chatMetadata[M.KEY], undefined);
});
