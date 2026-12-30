import { canEntitySeeEntry } from "./alias-merge.js";
import { activeBranchId } from "./model-core.js";
import { pendingTurns } from "./model.js";
import { measureDbStorageBreakdown } from "./storage-slimming.js";
import { explainContextSelection, summarizeExplanation, REASON_LABELS } from "./context-explain.js";
import { exportJournalMarkdown } from "./journal-markdown.js";
import { cleanPlaceholder } from "./epistemic.js";

function status(journal, json) {
  const { db, src, tabCoord } = journal;
  const pending = pendingTurns(db, src).length;
  const { totalBytes, budgetBytes, ratio } = measureDbStorageBreakdown(db);
  const mode = tabCoord?.getRuntimeMode?.()?.lockMode;
  const lockMode = ["web_locks", "storage_lease"].includes(mode) ? mode : "memory_only";
  const percent = Number((ratio * 100).toFixed(2));
  return json ? JSON.stringify({ pendingTurns: pending, totalBytes, budgetBytes, ratio, percent, lockMode })
    : `待整理 ${pending} 回合 · 存档 ${totalBytes} 字节 / 600 KB（${percent}%） · 锁模式 ${lockMode}`;
}

function explain({ db, src, preview }, ctx, json) {
  const entries = explainContextSelection(db, src ?? [], preview ?? {}, {
    context: ctx, redactEpistemic: true,
  });
  const counts = summarizeExplanation(entries);
  return json ? JSON.stringify({ counts }) : Object.entries(counts)
    .map(([code, n]) => REASON_LABELS[code] + " " + n).join(" · ") || "暂无记录";
}

function scrub(text) {
  return text.replace(/unknown/gi, "")
    .replace(/[a-z]:[\\/][^\r\n]*/gi, "〔路径已省略〕")
    .replace(/(?:\d{1,3}\.){3}\d{1,3}|(?:[a-f\d]{1,4}:){3,7}[a-f\d]{1,4}|(?:[a-f\d]{0,4}:){1,6}:(?:[a-f\d]{1,4}(?::[a-f\d]{1,4})*)?/gi, "〔地址已省略〕");
}

// The Markdown codec checks direct sources. Propagate denials before rendering
// so even a summary of another summary cannot reveal a hidden ancestor.
function protectAncestors(view, viewer) {
  const branch = activeBranchId(view);
  const rows = [...view.records, ...view.guards].filter(r => r && r.valid !== false &&
    !r.retired && (r.branchId ?? "main") === branch);
  const recordsById = new Map(rows.map(r => [r.id, r]));
  const children = new Map(), denied = new Set();
  for (const row of rows) {
    const sources = [...(row.sources ?? []), ...(row.lineage?.sourceIds ?? [])];
    const probe = { ...row, sources };
    const allowed = entry => canEntitySeeEntry(entry, viewer, view.entityRegistry, { recordsById });
    if (!allowed(probe) || (row.sourceFloors?.length && !allowed({ ...probe, sources: [] })))
      denied.add(row);
    const parents = sources.map(ref => recordsById.get(ref?.id ?? ref));
    if (row.sourceFloors?.length)
      parents.push(...rows.filter(r => row.sourceFloors.includes(r.index ?? r.floor)));
    for (const parent of parents) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(row);
    }
  }
  for (const parent of denied)
    for (const child of children.get(parent) ?? []) denied.add(child);
  const protect = row => denied.has(row) ? { ...row, knownBy: [] } : row;
  return { ...view, records: view.records.map(protect), guards: view.guards.map(protect) };
}

function markdown(db, args) {
  const scoped = Object.hasOwn(args, "viewer");
  const viewer = scoped ? cleanPlaceholder(args.viewer) : "public";
  if ((scoped && !["string", "number"].includes(typeof args.viewer)) || !viewer || viewer.normalize("NFKC") === "0") return "请指定有效的角色 ID";
  const registry = scoped ? db.entityRegistry : [{ id: viewer, name: "公开", kind: "person" }];
  const items = Array.isArray(registry) ? registry : registry?.items;
  if (!items?.some(item => item?.id === viewer)) return "请指定有效的角色 ID";

  // Keep denied rows as ancestry guards. A made-up public viewer must never
  // acquire rights through a matching real entity ID or alias.
  function guard(row) {
    const acl = [row, row?.epistemic].filter(Boolean);
    const listed = acl.some(r => Object.hasOwn(r, "knownBy"));
    if ((!scoped && listed) || (!listed && acl.some(r => r.restricted || r.scopeKind === "restricted")))
      return { ...row, knownBy: [] };
    return row;
  }
  const view = { ...db, entityRegistry: registry, records: (db.records ?? []).map(guard),
    guards: (db.guards ?? []).map(guard) };
  const output = scrub(exportJournalMarkdown(protectAncestors(view, viewer), { viewerEntityId: viewer }));
  return args.format === "text" ? output.replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/^#{2,4} |^\- |\*\*/gm, "").trim() || "暂无可见记录" : output;
}

export function runReadonlyCommand(action, namedArgs, ctx, journal) {
  const args = namedArgs ?? {};
  if (!journal?.db || journal.hasChat === false ||
      (journal.identity && journal.owner !== journal.identity())) return "请先打开当前聊天";
  const json = args.format === "json";
  switch (action) {
    case "status": return status(journal, json);
    case "explain": return explain(journal, ctx, json);
    case "export-md": return markdown(journal.db, args);
    default: return "不支持的命令";
  }
}
