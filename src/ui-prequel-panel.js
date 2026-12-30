import { backupPrequelToWorldbook, PREQUEL_BADGE_MAP } from "./ui-v32-closures.js";
import { buildPrequelBundle } from "./prequel-bundle.js";
import { prequelStore } from "./prequel-store.js";
import { prequelWarmup } from "./context-prequel.js";
import { validatePrequelRefs } from "./prequel.js";
import { measureDbStorageBreakdown, planStorageSlimming, runSealAndSlimTx } from "./storage-slimming.js";
import { cleanPlaceholder } from "./epistemic.js";
import { E, disclosure } from "./ui-dom.js";

function storageBar(ui, box, current) {
  const j = ui.j, bar = E("div", null, "sj-slim-bar");
  let busy = false;
  function render(confirm = false) {
    bar.remove?.();
    if (typeof bar.replaceChildren === "function") bar.replaceChildren();
    else if (Array.isArray(bar.children)) bar.children.length = 0;
    if (!box.open || !current()) return;
    const db = j.db, revision = db.revision, hostApi = j.context();
    const { level, ratio } = measureDbStorageBreakdown(db);
    const plan = planStorageSlimming(db, hostApi.chat);
    if (level === "ok" && !plan.reclaimableBytes) return;
    const size = (plan.reclaimableBytes / 1024).toFixed(1) + " KB";
    const label = E("span", confirm && plan.eligible
      ? `封存 #${plan.floorRange.join("–#")} → 释放 ${size}`
      : `存储 ${Math.round(ratio * 100)}% · 可释 ${size}`);
    label.title = label.textContent;
    bar.append(label);
    box.querySelector("summary").after(bar);
    const button = (text, click) => {
      const b = E("button", text);
      b.type = "button";
      b.onclick = click;
      bar.append(b);
      return b;
    };
    if (!confirm || !plan.eligible) {
      button("封卷瘦身", () => render(true)).disabled = !plan.reclaimableBytes || busy;
      return;
    }
    const worldName = db.settings.worldName?.trim();
    const live = () => current() && j.db === db && db.revision === revision &&
      db.settings.worldName?.trim() === worldName && !j.busy;
    const assertEpoch = () => {
      if (!live() || JSON.stringify(planStorageSlimming(db, j.context().chat)) !== JSON.stringify(plan))
        throw Error("存档已变化，请重新确认");
    };
    const submit = button("确认封卷", () => ui.run(async () => {
      if (busy) return;
      if (!worldName) throw Error("请先设置备份世界书");
      if (typeof hostApi?.loadWorldInfo !== "function" || typeof hostApi?.saveWorldInfo !== "function")
        throw Error("当前酒馆不支持世界书备份，暂不删减记录");
      busy = submit.disabled = cancel.disabled = true;
      try {
        await runSealAndSlimTx({
          getSnapshot: () => db, assertEpoch,
          commitDb: (next, { reason }) => j.change(target => {
            assertEpoch();
            target.records = next.records;
            target.archives = next.archives;
            target.tombstones = next.tombstones;
            target.settings.prequelRefs = next.settings.prequelRefs;
            prequelWarmup.invalidate(j);
          }, reason, {}), // Avoid copying sealed records back into the persistent undo log.
        }, plan, {
          saveBundleToIdb: async bundle => await prequelStore.put(bundle) && prequelStore.mode === "indexedDB",
          readBundleFromIdb: async key => {
            const value = await prequelStore.get(key);
            return prequelStore.mode === "indexedDB" ? value : null;
          },
          writeWorldInfoBackup: options => backupPrequelToWorldbook({
            ...options, worldName, hostApi, current: live,
          }),
        });
      } finally {
        busy = false;
        render();
      }
    }));
    const cancel = button("取消", () => render());
  }
  box.addEventListener("toggle", () => render());
  return render;
}

export function prequelPanel(ui, parent, current) {
  const j = ui.j;
  const box = disclosure(parent, "前传卷", false, "sj-prequel", "settings:prequel");
  const updateStorage = storageBar(ui, box, current);
  const actions = E("div", null, "sj-pq-row"), rows = E("div");
  const select = E("select");
  select.setAttribute("aria-label", "前传卷");
  const refs = () => j.db.settings.prequelRefs ?? [];
  const title = t => Array.from(cleanPlaceholder(t) ?? "前传卷").slice(0, 24).join("");
  async function save(next) {
    if (!current()) return;
    next = next.map((r, i) => ({ ...r, order: next.length - i }));
    if (!validatePrequelRefs(next)) throw Error("前传卷引用无效");
    await j.change(({ settings }) => {
      settings.prequelRefs = next;
      prequelWarmup.invalidate(j);
    }, "前传卷");
    if (current()) await refresh();
  }
  ui.button(actions, "生成", async () => {
    if (!current()) return;
    const b = await buildPrequelBundle(j.db, { title: title(j.context().name2) });
    if (!current()) return;
    if (!b.payload.records.length) throw Error("没有可用的前传记录");
    if (!await prequelStore.put(b)) throw Error("前传卷过大");
    if (current()) await refresh(b.bundleId);
  }).disabled = !current();
  actions.append(select);
  const mount = ui.button(actions, "挂载", async () => {
    const b = await prequelStore.get(select.value);
    if (!current() || !b || refs().length >= 3 || refs().some(r => r.sourceKey === b.bundleId)) return;
    await save([...refs(), {
      refId: b.contentHash.slice(0, 24), title: title(b.payload.title),
      sourceKey: b.bundleId, sourceType: "external_snapshot_ref", entryPrefix: "pq",
      contentHash: b.contentHash, charBindingKey: j.db.bookId, enabled: true, maxBudgetRatio: 0.25,
    }]);
  });
  mount.disabled = true;
  box.append(actions, rows);
  let sequence = 0;
  async function refresh(selected) {
    updateStorage();
    const ticket = ++sequence;
    if (refs().length && current()) await prequelWarmup.warmup(j);
    const all = await prequelStore.list();
    if (!current() || ticket !== sequence) return;
    select.replaceChildren();
    rows.replaceChildren();
    const items = refs();
    if (!validatePrequelRefs(items)) return;
    for (const b of all) {
      if (items.some(r => r.sourceKey === b.bundleId)) continue;
      const opt = E("option", title(b.title) + " · " + b.contentHash.slice(0, 6));
      opt.value = b.bundleId;
      opt.selected = selected === b.bundleId;
      select.append(opt);
    }
    select.disabled = mount.disabled = items.length >= 3 || !select.children.length;
    items.forEach((ref, i) => {
      const row = E("div", null, "sj-pq-row");
      const check = E("input");
      check.type = "checkbox";
      check.setAttribute("aria-label", "启用" + title(ref.title));
      check.checked = ref.enabled;
      check.onchange = () => ui.run(() => save(items.map(r => r === ref ? { ...r, enabled: check.checked } : r)));
      row.append(check, E("span", title(ref.title)));
      const local = all.some(b => b.bundleId === ref.sourceKey && b.contentHash === ref.contentHash);
      let code = prequelWarmup.recoveryStatus(j)?.[ref.refId];
      if (!local && code === "idb_hit") code = "missing_unverified";
      const badge = PREQUEL_BADGE_MAP[code] ?? (local ? PREQUEL_BADGE_MAP.idb_hit : PREQUEL_BADGE_MAP.missing_unverified);
      const state = E("small", badge.label, badge.tone === "ok" ? "sj-pill" : "sj-pq-missing");
      state.dataset.tone = badge.tone;
      state.setAttribute("role", "status");
      row.append(state);
      if (badge.action) {
        const label = { backup: "备份世界书", rebackup: "重备份", retry: "重试读取" }[badge.action];
        const live = () => current() && ticket === sequence && refs().includes(ref);
        ui.button(row, label, async () => {
          if (!live()) return;
          const worldName = j.db.settings.worldName?.trim();
          const hostApi = j.context();
          const bundle = await prequelStore.get(ref.sourceKey);
          if (!live()) return;
          if (badge.action === "retry" || !bundle) {
            if (!bundle && worldName && hostApi.loadWorldInfo) {
              const recovered = await prequelStore.recover(ref, () => hostApi.loadWorldInfo(worldName));
              if (live() && recovered.bundle) await prequelStore.put(recovered.bundle);
            }
            if (!live()) return;
            prequelWarmup.invalidate(j);
            return refresh();
          }
          if (!worldName) {
            state.textContent = "请设置世界书";
            return;
          }
          const result = await backupPrequelToWorldbook({ worldName, bundle, ref, hostApi, current: live });
          if (live()) state.textContent = result.ok ? "已备份" : ({
            WI_EDITOR_BUSY: "编辑器使用中", WI_READBACK_MISMATCH: "读回不一致",
          }[result.code] ?? "备份失败");
        });
      }
      for (const [label, n] of [["上移", i - 1], ["下移", i + 1]]) {
        ui.button(row, label, () => {
          const next = items.slice();
          [next[i], next[n]] = [next[n], next[i]];
          return save(next);
        }).disabled = !items[n];
      }
      ui.button(row, "卸载", () => save(items.filter(r => r !== ref)));
      rows.append(row);
    });
  }
  void refresh();
}

export { prequelPanel as renderPrequelPanel };
