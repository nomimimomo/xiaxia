import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { sha256Fallback } from "../src/crypto.js";
import { panelRect } from "../src/viewport.js";
import { recognizeDate } from "../src/time.js";
import * as M from "../src/model.js";
import { recordUndo, restoreUndo } from "../src/recovery.js";

test("局域网 HTTP 的 SHA256 降级与标准结果一致", () => {
  for (const text of ["", "abc", "剧情记忆🙂", "a".repeat(100000)])
    assert.equal(
      sha256Fallback(text),
      createHash("sha256").update(text).digest("hex"),
    );
});
test("竖屏、横屏、键盘、缩放偏移始终在实际可视区域居中", () => {
  for (const vp of [
    { width: 390, height: 844 },
    { width: 844, height: 390 },
    { width: 390, height: 330, offsetTop: 240 },
    { width: 320, height: 470, offsetLeft: 160, offsetTop: 90 },
  ]) {
    const r = panelRect(vp);
    assert.ok(
      Math.abs(r.left + r.width / 2 - ((vp.offsetLeft ?? 0) + vp.width / 2)) <
        0.01,
    );
    assert.ok(
      Math.abs(r.top + r.height / 2 - ((vp.offsetTop ?? 0) + vp.height / 2)) <
        0.01,
    );
    assert.ok(r.width <= vp.width && r.height <= vp.height);
  }
});
test("安全区和异常面板尺寸被限制在可见区域内", () => {
  const r = panelRect(
    { width: 390, height: 844 },
    { panelWidth: 200, panelHeight: -3 },
    { top: 44, bottom: 34 },
  );
  assert.ok(r.top >= 44);
  assert.ok(r.top + r.height <= 844 - 34);
  assert.ok(r.left >= 0 && r.left + r.width <= 390);
});
test("ISO 年月和闰日保留精度，可靠锚点支持跨月相对时间", () => {
  assert.equal(recognizeDate("2032-04").value, "2032-04");
  assert.equal(recognizeDate("2032-02-29").value, "2032-02-29");
  assert.equal(recognizeDate("2031-02-29").value, "");
  assert.equal(recognizeDate("第二天", "2032-02-29").value, "2032-03-01");
  assert.equal(recognizeDate("上个月", "2032-01").value, "2031-12");
  assert.equal(recognizeDate("昨天").value, "");
  assert.equal(recognizeDate("十年前", "2032").value, "2022");
});
async function book() {
  const db = M.fresh("old"),
    src = await M.sources([{ mes: "2030-01-01 正文" }]);
  const r = M.upsert(db, src[0], "剧情");
  db.events.push({
    id: "event",
    title: "经历",
    text: "经历",
    sources: [r.id],
    importance: 2,
    date: r.date,
    valid: true,
  });
  return { db, src, r };
}
test("导入的嵌套断链或版本异常完全拒绝，目标不发生部分写入", async () => {
  const { db } = await book();
  for (const mutate of [
    (p) => (p.events[0].sources = ["missing"]),
    (p) => (p.records[0].date.value = "2030-99-99"),
    (p) => (p.records[0].revision = -1),
    (p) => p.records.push(structuredClone(p.records[0])),
    (p) => (p.events[0].importance = 99),
  ]) {
    const pack = M.exportBook(db);
    mutate(pack);
    const target = M.fresh("new"),
      before = JSON.stringify(target);
    assert.throws(() => M.importBook(target, pack));
    assert.equal(JSON.stringify(target), before);
  }
});
test("代谢后来源索引可承接、导出、导入，不导出被淘汰正文", async () => {
  const { db, src, r } = await book();
  db.archives.push({
    id: "month",
    period: "2030-01",
    text: "月份故事",
    sources: [{ id: r.id, revision: r.revision }],
    valid: true,
  });
  db.settings.window = 0;
  db.settings.monthAge = 0;
  M.retire(db, [{ id: r.id, action: "retire", reason: "普通日常已归档" }]);
  const plan = await M.chooseLayers(db, src, (t) => t.length);
  assert.ok(plan.chosen.includes("month"));
  const pack = M.exportBook(db);
  assert.equal(pack.records.length, 0);
  assert.equal(pack.provenance.length, 1);
  assert.equal(pack.provenance[0].text, undefined);
  const target = M.fresh("new");
  M.importBook(target, pack);
  M.reconcile(target, []);
  assert.equal(target.archives[0].valid, true);
});
test("增量撤销只保留变更记录，恢复后不修改原聊天", async () => {
  const { db } = await book();
  for (let i = 0; i < 100; i++)
    db.records.push({ ...structuredClone(db.records[0]), id: "r" + i });
  const before = structuredClone(db);
  db.records[0].text = "人工修改";
  recordUndo(db, before, "编辑");
  assert.equal(db.undo[0].patch.collections.records.length, 1);
  assert.equal(db.undo[0].data, undefined);
  restoreUndo(db);
  assert.equal(db.records[0].text, "剧情");
  assert.equal(db.records.length, 101);
});
