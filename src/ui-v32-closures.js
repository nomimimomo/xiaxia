import { applyAliasMerge, proposeAliasMerges } from "./alias-merge.js";
import { BoundedUndoStack } from "./undo-stack.js";
import { blockedArchive } from "./epistemic-partition.js";
import { buildWorldbookBackupEntry, planPrequelRecovery } from "./prequel-recovery.js";
import { E, disclosure } from "./ui-dom.js";

export function partitionAliasProposals(proposals, entityRegistry, minConfidence = 0.9) {
  const names = new Map((entityRegistry?.items ?? []).map(e => [e.id, String(e.name ?? "").trim()]));
  const ready = [], conflicted = [];
  for (const p of proposals ?? []) {
    if (!Array.isArray(p?.aliasIds) || !p.aliasIds.length) continue;
    const [primary, ...aliases] = [p.primaryId, ...p.aliasIds].map(id => names.get(id));
    if ([primary, ...aliases].some(n => !n || n === "0" || /unknown/i.test(n))) continue;
    const row = { ...p, label: primary + " ← " + aliases.join("、"), selectable: p.conflict === null };
    if (!row.selectable) conflicted.push(row);
    else if (p.recommended || p.score >= minConfidence) ready.push(row);
  }
  return { ready, conflicted };
}

const messages = {
  VERSION_DRIFT: "版本已变化", PATCH_TOO_LARGE: "撤销内容过大",
  AVATAR_CONFLICT: "头像冲突", MERGE_CONFLICT: "别名冲突",
};
const version = db => db.stateVersion ?? db.revision ?? 0;
const pending = new WeakSet();

export function renderAliasMergeBar(ui, parent, options = {}) {
  const j = ui.j, db = j.db, epoch = j.epoch, revision = db.revision, stamp = version(db);
  if (ui.isReadonly() || !db.entityRegistry) return;
  const proposals = options.proposals ?? proposeAliasMerges(db.entityRegistry, db.records);
  const { ready, conflicted } = partitionAliasProposals(proposals, db.entityRegistry, options.minConfidence);
  const count = ready.length + conflicted.length;
  if (!count) return;
  const bar = disclosure(parent, "候选别名 " + count, false, "sj-inline-bar");
  for (const { primaryId, aliasIds, label } of ready) {
    const row = E("div", null, "sj-closure-row");
    const status = E("small"), button = E("button", "合并");
    status.setAttribute("role", "status");
    button.type = "button";
    row.append(E("span", label), status, button);
    bar.append(row);
    // Journal memory frames use a different patch format. Keep this inverse local.
    const undoStack = new BoundedUndoStack(1);
    let merged = false, expected = revision, stateVersion = stamp;
    button.onclick = async () => {
      if (pending.has(j) || ui.isReadonly()) return;
      if (ui.j !== j || epoch !== j.epoch || db !== j.db ||
          expected !== db.revision || stateVersion !== version(db)) {
        status.textContent = messages.VERSION_DRIFT;
        return;
      }
      pending.add(j);
      button.disabled = true;
      const before = undoStack.frames.slice();
      const tx = {};
      let result;
      try {
        await j.change(book => {
          if (merged) {
            result = undoStack.popAndApplyInverse(book);
            if (result.ok) book.entityRegistry = result.nextJournal.entityRegistry;
          } else {
            result = (options.applyAliasMerge ?? applyAliasMerge)(book.entityRegistry, {
              primaryId, aliasIds, userConfirmed: true, undoStack, stateVersion, records: book.records,
            });
          }
          tx.skip = !result.ok;
        }, merged ? "撤销别名合并" : "合并别名", tx);
        if (!result?.ok) {
          status.textContent = messages[result?.error ?? result?.reason ?? result?.code] ?? "操作失败";
          return;
        }
        merged = !merged;
        expected = j.db.revision;
        stateVersion = version(j.db);
        if (merged && undoStack.frames.length) undoStack.frames[0].afterStateVersion = stateVersion;
        status.textContent = "";
        button.textContent = merged ? "撤销" : "合并";
        if (!merged) ui.render?.();
      } catch (error) {
        undoStack.frames = before;
        status.textContent = messages[error.code ?? error.message] ?? "保存失败";
      } finally {
        button.disabled = false;
        pending.delete(j);
      }
    };
  }
  if (conflicted.length) {
    const list = disclosure(bar, "冲突 " + conflicted.length);
    for (const p of conflicted) list.append(E("div", p.label, "sj-alias-conflict"));
  }
  return bar;
}

export const PREQUEL_BADGE_MAP = Object.freeze({
  idb_hit: { label: "本地就绪", tone: "ok", action: "backup" },
  recovered_from_worldbook: { label: "世界书已恢复", tone: "ok", action: null },
  hash_mismatch: { label: "校验不一致", tone: "warn", action: "rebackup" },
  missing_unverified: { label: "待恢复", tone: "err", action: "retry" },
});

export function isWorldInfoEditorBusy(doc = globalThis.document) {
  if (doc?.querySelector?.("#WorldInfo.openDrawer") ||
      doc?.getElementById?.("WorldInfo")?.classList?.contains("openDrawer")) return true;
  const el = doc?.activeElement;
  return !!el && (el.isContentEditable || el.contentEditable === "true" || /^(input|textarea|select)$/i.test(el.tagName)) &&
    ["world_popup", "world_popup_entries_list"].some(id =>
      el.closest?.("#" + id) || (doc.getElementById?.(id) ?? doc.querySelector?.("#" + id))?.contains?.(el));
}

const writing = new Set();
export async function backupPrequelToWorldbook({ worldName, bundle, ref, hostApi, verifyHash, doc, current = () => true }) {
  const fail = code => ({ ok: false, code, mountRef: ref });
  if (isWorldInfoEditorBusy(doc) || writing.has(worldName)) return fail("WI_EDITOR_BUSY");
  if (!worldName?.trim() || !hostApi?.saveWorldInfo || !hostApi.loadWorldInfo) return fail("WI_UNAVAILABLE");
  writing.add(worldName);
  let wrote = false;
  try {
    const entry = { ...buildWorldbookBackupEntry(bundle, ref), disable: true, constant: false };
    const valid = await planPrequelRecovery({ ref, idbBundle: bundle, verifyHash });
    if (!valid.bundle) return fail("WI_INVALID_BUNDLE");
    const book = await hostApi.loadWorldInfo(worldName);
    if (!book?.entries || typeof book.entries !== "object" || Array.isArray(book.entries)) return fail("WI_UNAVAILABLE");
    const old = Object.keys(book.entries).find(k =>
      book.entries[k]?.comment === entry.comment && book.entries[k].disable === true);
    const uid = old === undefined
      ? Math.max(-1, ...Object.keys(book.entries).map(Number).filter(Number.isFinite)) + 1 : Number(old);
    if (!Number.isSafeInteger(uid) || uid < 0 || (old !== undefined && String(uid) !== old)) return fail("WI_INVALID_UID");
    const nextBook = structuredClone(book);
    nextBook.entries[uid] = { ...entry, uid };
    if (!current() || isWorldInfoEditorBusy(doc)) return fail("WI_EDITOR_BUSY");
    await hostApi.saveWorldInfo(worldName, nextBook, true);
    wrote = true;
    const saved = (await hostApi.loadWorldInfo(worldName))?.entries?.[uid];
    if (saved?.disable !== true || saved.constant !== false || saved.content !== entry.content ||
        !(await planPrequelRecovery({ ref, worldbookEntries: [saved], verifyHash })).bundle)
      return fail("WI_READBACK_MISMATCH");
    return { ok: true, uid, mountRef: ref };
  } catch {
    return fail(wrote ? "WI_READBACK_MISMATCH" : "WI_BACKUP_FAILED");
  } finally {
    writing.delete(worldName);
  }
}

export function resolveArchiveRecoveryAction(archive) {
  if (!blockedArchive(archive) || archive?.dirtyReason !== "epistemic_downgrade") return null;
  return archive.manual || archive.protected || archive.manualLock
    ? { badge: "已熔断 · 对比重算", mode: "locked_diff_confirm", requireExplicitConfirm: true }
    : { badge: "已熔断 · 重算", mode: "unlocked_rebucket", requireExplicitConfirm: false };
}
