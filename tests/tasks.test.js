import test from "node:test";
import assert from "node:assert/strict";
import { Journal } from "../src/journal.js";
import * as M from "../src/model.js";
import { archiveInput } from "../src/archive.js";
import { handoff } from "../src/handoff.js";
import { guardNote, mirrorNote } from "../src/mirrors.js";

async function fixture(n = 3) {
  const c = {
    chatId: "test",
    characterId: 0,
    characters: [{ name: "测试", avatar: "test.png" }],
    chat: Array.from({ length: n }, (_, i) => ({
      mes: `2030-01-0${i + 1} 真实剧情${i}`,
      is_user: i % 2 === 0,
    })),
    chatMetadata: {},
    setExtensionPrompt() {},
    getTokenCountAsync: async (t) => t.length,
    getRequestHeaders: () => ({}),
    getPresetManager: () => ({ getSelectedPresetName: () => "" }),
    saveChat: async () => {},
    symbols: { ignore: Symbol.for("ignore") },
  };
  const j = new Journal(() => c);
  j.readServer = async () => structuredClone(c.chatMetadata[M.KEY]);
  await j.load();
  return { j, c };
}
test("批量遗漏只重试缺失项，继续任务固定原提示词和版本", async () => {
  const { j } = await fixture();
  let calls = 0;
  const original = j.db.settings.prompt;
  j.request = async (input) => {
    calls++;
    const payload = JSON.parse(input.slice(input.lastIndexOf("\n") + 1));
    return JSON.stringify(
      payload
        .filter((_, i) => i !== 1)
        .map((x) => ({ id: x.id, text: "已完成 " + x.text })),
    );
  };
  await j.batch();
  const task = j.db.tasks[0];
  assert.equal(task.done.length, 2);
  assert.equal(task.failed.length, 1);
  j.db.settings.prompt = "后来修改的提示词";
  j.request = async (input) => {
    calls++;
    assert.ok(input.startsWith(original));
    assert.ok(!input.startsWith(j.db.settings.prompt));
    return "逐楼补齐正文";
  };
  await j.resumeTask(task.id, true);
  assert.equal(calls, 2);
  assert.equal(task.done.length, 3);
  assert.equal(task.failed.length, 0);
  assert.equal(task.status, "done");
});
test("完整输入预算包含提示词，超预算不会发起付费请求", async () => {
  const { j } = await fixture(1);
  j.db.settings.prompt = "提示".repeat(5000);
  j.db.settings.inputBudget = 100;
  let calls = 0;
  j.request = async () => {
    calls++;
    return "错误";
  };
  await j.batch();
  assert.equal(calls, 0);
  assert.match(j.db.tasks[0].failed[0].reason, /预算/);
});
test("任务中断后来源版本改变，继续时不请求旧目标", async () => {
  const { j, c } = await fixture(1);
  j.request = async () => {
    throw Error("连接暂不可用");
  };
  await j.batch();
  const task = j.db.tasks[0];
  c.chat[0].mes = "已修改的新剧情";
  let calls = 0;
  j.request = async () => {
    calls++;
    return "不应生成";
  };
  await j.resumeTask(task.id);
  assert.equal(calls, 0);
  assert.match(task.failed[0].reason, /变化/);
});
test("保存读回同 revision 但内容被改写也会失败", async () => {
  const { j } = await fixture(1);
  j.readServer = async (c) => {
    const db = structuredClone(c.chatMetadata[M.KEY]);
    db.settings.window = 99;
    return db;
  };
  await assert.rejects(() => j.save(), /内容不一致/);
  assert.equal(j.saved, false);
});
test("连续保存串行执行，失败后队列仍可继续", async () => {
  const { j, c } = await fixture(1);
  let active = 0,
    max = 0;
  c.saveChat = async () => {
    active++;
    max = Math.max(max, active);
    await new Promise((r) => setTimeout(r, 2));
    active--;
  };
  await Promise.all([j.save(), j.save(), j.save()]);
  assert.equal(max, 1);
  assert.equal(j.saved, true);
});
test("人工保护在代谢预览后发生变化时，执行不会覆盖", async () => {
  const { j } = await fixture(1),
    r = M.upsert(j.db, j.src[0], "重要细节");
  j.db.archives.push({
    id: "archive",
    period: "2030-01",
    text: "往事",
    sources: [{ id: r.id, revision: r.revision }],
    valid: true,
  });
  const plan = M.metabolism(j.db, "2040-01");
  r.protected = true;
  M.retire(j.db, plan);
  assert.equal(r.text, "重要细节");
  assert.ok(!r.retired);
});
test("月份增量整理沿用有效旧总结，不凭空重建已经退出的细节", async () => {
  const { j } = await fixture(2);
  const [a, b] = j.src.map((s) => M.upsert(j.db, s, "经过 " + s.index));
  j.db.archives.push({
    id: "month",
    period: "2030-01",
    text: "已整理的月初故事",
    sources: [{ id: a.id, revision: a.revision }],
    valid: true,
  });
  M.retire(j.db, [{ id: a.id, action: "retire", reason: "归档" }]);
  const input = archiveInput(j.db, "2030-01");
  assert.equal(input.sources.length, 2);
  assert.deepEqual(
    input.units.map((x) => x.text),
    ["已整理的月初故事", b.text],
  );
  j.db.archives[0].valid = false;
  assert.throws(() => archiveInput(j.db, "2030-01"), /不能凭空重建/);
});
test("宏模式没有注入槽授权时不省略可见原文", async () => {
  const { j, c } = await fixture(3);
  j.src.forEach((s) => M.upsert(j.db, s, "摘要"));
  j.db.settings.window = 0;
  j.db.settings.injectMode = "macro";
  const request = structuredClone(c.chat);
  await handoff(j, request, 8000, "normal");
  assert.ok(request.every((m) => !m.extra[c.symbols.ignore]));
});
test("纪念日独立来源在删除原楼层后同步失效", async () => {
  const { j, c } = await fixture(1),
    r = M.upsert(j.db, j.src[0], "相识");
  j.db.anniversaries.push({
    id: "a",
    date: "2030-01-01",
    name: "相识日",
    sources: [r.id],
  });
  c.chat = [];
  await j.refresh();
  assert.equal(j.db.anniversaries[0].valid, false);
});
test("作者注释投影源失效时仅移除专属区域，保留用户文字", async () => {
  globalThis.document = { querySelector: () => null };
  const { j, c } = await fixture(1);
  j.db.settings.window = 0;
  j.db.settings.inject = false;
  M.upsert(j.db, j.src[0], "回忆");
  c.chatMetadata.note_prompt = "用户原有注释\n";
  await mirrorNote(j);
  assert.ok(c.chatMetadata.note_prompt.includes("回忆"));
  c.chat[0].mes = "另一段剧情";
  await guardNote(j);
  assert.equal(c.chatMetadata.note_prompt, "用户原有注释\n");
  assert.equal(j.db.noteMirrorHash, undefined);
});

// SillyTavern syncSwipeToMes replaces extra from swipe_info, rather than only
// changing mes. These fixtures mirror that behavior instead of a simplified Roll.
test("原生 Swipe 整体替换 extra 后身份及旧版本摘要仍可恢复", async () => {
  const message = {
    mes: "甲正文",
    swipe_id: 0,
    swipes: ["甲正文", "乙正文"],
    swipe_info: [{ extra: {} }, { extra: {} }],
  };
  const src = await M.sources([message]),
    db = M.fresh("chat");
  M.upsert(db, src[0], "甲摘要");
  message.mes = "乙正文";
  message.extra = structuredClone(message.swipe_info[1].extra);
  let now = await M.sources([message]);
  M.reconcile(db, now);
  assert.equal(now[0].id, src[0].id);
  assert.equal(db.records[0].valid, false);
  message.mes = "甲正文";
  message.extra = structuredClone(message.swipe_info[0].extra);
  now = await M.sources([message]);
  M.reconcile(db, now);
  assert.equal(db.records[0].valid, true);
  const reloaded = structuredClone(message);
  assert.equal((await M.sources([reloaded]))[0].id, src[0].id);
});
test("隐藏归属跨 Swipe 保持，恢复时清理各版本自己的标记", async () => {
  const message = {
    mes: "甲",
    swipes: ["甲", "乙"],
    swipe_info: [{ extra: {} }, { extra: {} }],
  };
  await M.sources([message]);
  message.is_system = true;
  M.setOwnedHidden(message, true);
  message.extra = structuredClone(message.swipe_info[1].extra);
  assert.equal((await M.sources([message]))[0].owned, true);
  M.setOwnedHidden(message, false);
  assert.ok(message.swipe_info.every((x) => !x.extra.storyJournalHidden));
});
test("用户手动解除插件隐藏后，自动隐藏尊重该楼层例外", async () => {
  const { j, c } = await fixture(1);
  j.db.settings.window = 0;
  j.db.settings.autoHide = true;
  M.upsert(j.db, j.src[0], "摘要");
  await j.save();
  await j.hide();
  assert.equal(c.chat[0].is_system, true);
  c.chat[0].is_system = false;
  await j.refresh();
  assert.ok(j.db.settings.hideExempt.includes(j.src[0].id));
  await j.save();
  await j.hide();
  assert.equal(c.chat[0].is_system, false);
});
test("相对日期接入摘要，锚点正文变化会使关联日期与归档待核对", async () => {
  const { j, c } = await fixture(2);
  c.chat[0].mes = "2032-02-29 真实事件";
  c.chat[1].mes = "第二天，两人搬家。";
  await j.refresh();
  const a = M.upsert(j.db, j.src[0], "当天事件"),
    b = M.upsert(j.db, j.src[1], "搬家");
  assert.equal(b.date.value, "2032-03-01");
  j.db.archives.push({
    id: "month",
    period: "2032-03",
    text: "三月搬家",
    sources: [{ id: b.id, revision: b.revision }],
    valid: true,
  });
  c.chat[0].mes = "2032-03-03 修改了日期";
  await j.refresh();
  assert.equal(b.date.anchorInvalid, true);
  assert.equal(j.db.archives[0].valid, false);
  assert.equal(a.valid, false);
});
test("未来计划不落到已发生日期；回忆行为与历史事件候选分开", async () => {
  const { j, c } = await fixture(3);
  c.chat[0].mes = "2032-04-01 已发生";
  c.chat[1].mes = "计划三天后出门。";
  c.chat[2].mes = "想起三年前的一件往事。";
  await j.refresh();
  M.upsert(j.db, j.src[0], "已发生");
  const plan = M.upsert(j.db, j.src[1], "讨论了计划"),
    recall = M.upsert(j.db, j.src[2], "回忆旧事");
  assert.equal(plan.date.value, "");
  assert.equal(recall.date.value, "2032-04-01");
  assert.equal(recall.date.historicalCandidates[0].value, "2029");
});
test("排除楼层以稳定身份关联，删除中间楼层不会排错其他剧情", async () => {
  const { j, c } = await fixture(3);
  const excluded = j.src[2].id;
  j.db.settings.excluded = [2];
  j.db.settings.excludedSourceIds = [excluded];
  c.chat.splice(1, 1);
  await j.refresh();
  const queue = M.pending(j.db, j.src);
  assert.equal(queue.length, 1);
  assert.ok(queue.every((s) => s.id !== excluded));
});

test("批量重做先保存草稿，人工摘要只有明确采用后才替换", async () => {
  const { j } = await fixture(1),
    r = M.upsert(j.db, j.src[0], "人工旧稿", { manual: true, protected: true });
  j.request = async (input) => {
    const payload = JSON.parse(input.slice(input.lastIndexOf("\n") + 1));
    return JSON.stringify(
      payload.map((x) => ({ id: x.id, text: "新生成的草稿" })),
    );
  };
  await j.batch(0, 0, false, true);
  assert.equal(r.text, "人工旧稿");
  const task = j.db.tasks[0];
  assert.equal(task.drafts.length, 1);
  await j.adoptSummaryDraft(task.id, j.src[0].id);
  assert.equal(j.db.records[0].text, "新生成的草稿");
  assert.equal(j.db.records[0].protected, true);
});
test("重做草稿采用前源正文变化则拒绝，保留旧稿", async () => {
  const { j, c } = await fixture(1),
    r = M.upsert(j.db, j.src[0], "旧稿");
  j.request = async () => JSON.stringify([{ id: j.src[0].id, text: "草稿" }]);
  await j.batch(0, 0, false, true);
  c.chat[0].mes = "改变后的正文";
  await assert.rejects(
    () => j.adoptSummaryDraft(j.db.tasks[0].id, j.src[0].id),
    /版本已变化/,
  );
  assert.equal(j.db.records[0].text, r.text);
});
test("状态栏与正文日期冲突待核对，不阻止摘要保存", async () => {
  const { j, c } = await fixture(1);
  j.db.settings.timeTag = "status";
  c.chat[0].mes = "2032年4月1日，出发。<status>2032年4月2日</status>";
  await j.refresh();
  const r = M.upsert(j.db, j.src[0], "出发了");
  assert.equal(r.text, "出发了");
  assert.equal(r.date.conflict, true);
  assert.match(r.date.basis, /冲突/);
});
test("状态栏单独提供日期时保留精度，不虚构日", async () => {
  const { j, c } = await fixture(1);
  j.db.settings.timeTag = "status";
  c.chat[0].mes = "两人整理了旧物。<status>2032年4月</status>";
  await j.refresh();
  const r = M.upsert(j.db, j.src[0], "整理旧物");
  assert.equal(r.date.value, "2032-04");
  assert.equal(r.date.precision, "month");
  assert.equal(r.date.conflict, false);
});

test("近期纪念日按剧情日期判断跨年，导出仍保留全部有效纪念日", async () => {
  const { j } = await fixture(1);
  assert.equal(
    M.anniversaryNear({ date: "2000-01-02", repeat: "year" }, "2032-12-30", 7),
    true,
  );
  assert.equal(
    M.anniversaryNear({ date: "2000-06-01", repeat: "year" }, "2032-12-30", 7),
    false,
  );
  assert.equal(
    M.anniversaryNear({ date: "2000-02-29", repeat: "year" }, "2031-03-01", 1),
    false,
  );
  j.db.anniversaries.push({
    id: "a",
    date: "2000-06-01",
    name: "远期纪念日",
    valid: true,
  });
  assert.equal(M.exportBook(j.db).anniversaries.length, 1);
});

test("普通事件正文随全部来源细节退出，不在事件索引里无限保留副本", async () => {
  const { j } = await fixture(1),
    r = M.upsert(j.db, j.src[0], "普通日常");
  j.db.archives.push({
    id: "a",
    period: "2030-01",
    text: "长期梗概",
    sources: [{ id: r.id, revision: r.revision }],
    valid: true,
  });
  j.db.events.push({
    id: "e",
    title: "日常",
    text: "普通细节副本",
    importance: 1,
    sources: [r.id],
    valid: true,
  });
  M.retire(j.db, [{ id: r.id, action: "retire", reason: "有效归档已承接" }]);
  assert.equal(j.db.events[0].text, "");
  assert.equal(j.db.events[0].retired, true);
});
