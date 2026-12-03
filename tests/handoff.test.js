import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../src/model.js";
import { Journal } from "../src/journal.js";
import { handoff } from "../src/handoff.js";
async function fixture() {
  const chat = Array.from({ length: 7 }, (_, i) => ({
    mes: `2030年1月${i + 1}日 正文${i}`,
    is_user: i % 2 === 0,
  }));
  const c = {
    chatId: "a",
    characterId: 0,
    chat,
    chatMetadata: {},
    setExtensionPrompt: (...a) => (c.slot = a),
    getTokenCountAsync: async (t) => t.length,
    symbols: { ignore: Symbol.for("ignore") },
    getPresetManager: () => ({ getSelectedPresetName: () => "" }),
  };
  const j = new Journal(() => c);
  await j.load();
  j.src.forEach((s) => M.upsert(j.db, s, "摘要" + s.index));
  j.db.settings.window = 2;
  j.db.settings.budget = 1000;
  return { j, c };
}
test("正文→摘要承接只改请求副本，原文、元数据和最近窗口不变", async () => {
  const { j, c } = await fixture();
  const before = structuredClone(c.chat),
    request = structuredClone(c.chat);
  await handoff(j, request, 8000, "normal");
  assert.deepEqual(c.chat, before);
  assert.equal(request[0].extra[c.symbols.ignore], true);
  assert.equal(request.at(-1).extra[c.symbols.ignore], undefined);
  assert.equal(request[0].mes, c.chat[0].mes);
  assert.equal(j.preview.replacedSources.length, 5);
});
test("总结超预算会退回可用摘要，不先错误声明覆盖", async () => {
  const { j } = await fixture();
  j.db.settings.budget = 30;
  j.db.settings.monthAge = 0;
  const rs = j.db.records.slice(0, 3);
  j.db.archives.push({
    id: "large",
    period: "2030-01",
    text: "很长".repeat(1000),
    sources: rs.map((r) => ({ id: r.id, revision: r.revision })),
    valid: true,
  });
  const p = await M.chooseLayers(j.db, j.src, (t) => t.length);
  assert.ok(!p.chosen.includes("large"));
  assert.ok(p.chosen.length > 0);
  assert.ok(p.sourceIds.length > 0);
});
test("有效长期总结覆盖摘要时不重复发送下级，来源改动后回退", async () => {
  const { j, c } = await fixture();
  j.db.settings.monthAge = 0;
  const rs = j.db.records.slice(0, 3);
  j.db.archives.push({
    id: "month",
    period: "2030-01",
    text: "本月往事",
    sources: rs.map((r) => ({ id: r.id, revision: r.revision })),
    valid: true,
  });
  let request = structuredClone(c.chat);
  await handoff(j, request, 8000, "normal");
  assert.ok(j.preview.chosen.includes("month"));
  assert.ok(!j.preview.chosen.includes(rs[0].id));
  c.chat[1].mes = "重新修改";
  request = structuredClone(c.chat);
  await handoff(j, request, 8000, "normal");
  assert.ok(!j.preview.chosen.includes("month"));
  assert.equal(request[1].extra[c.symbols.ignore], undefined);
});
test("没有稳定身份的请求副本和未知生成类型保持原文", async () => {
  const { j, c } = await fixture();
  const request = structuredClone(c.chat);
  request[0].extra = {};
  await handoff(j, request, 8000, "normal");
  assert.equal(request[0].extra[c.symbols.ignore], undefined);
  assert.ok(!j.preview.sourceIds.includes(j.src[0].id));
  const other = structuredClone(c.chat);
  await handoff(j, other, 8000, "continue");
  assert.ok(other.every((m) => !m.extra[c.symbols.ignore]));
});
test("摘要任务结束后原文完整保留", async () => {
  const { j, c } = await fixture();
  const texts = c.chat.map((m) => m.mes);
  await handoff(j, structuredClone(c.chat), 8000, "normal");
  assert.deepEqual(
    c.chat.map((m) => m.mes),
    texts,
  );
});
