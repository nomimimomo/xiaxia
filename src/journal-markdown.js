import { validDate } from "./time.js";
import { activeBranchId, DEFAULT_BRANCH_ID } from "./model-core.js";
import { canEntitySeeEntry, resolveCanonicalEntityId } from "./alias-merge.js";

const list = value => Array.isArray(value) ? value : [];
const safeText = value => typeof value === "string" ? value
  .replace(/unknown/gi, "")
  .replace(/(?:file:\/\/|(?<![a-z])[a-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:home|Users|mnt|tmp)\/)[^\r\n]*/gi, "〔路径已省略〕")
  .trim() : "";

export function escapeYamlScalar(val) {
  return JSON.stringify(safeText(val)).replace(/[<>\u007f-\u009f\u2028\u2029\ufeff]/g,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function escapeMdLine(text) {
  return safeText(text).replace(/[\s\p{Cc}]+/gu, " ")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/[\\*_[\]~|#^$`]/g, "\\$&");
}

function journalDate(row, pending) {
  if (row.date?.conflict || row.date?.anchorInvalid) return "";
  // A target is never a calendar anchor. Plans may have a dated conversation.
  const dates = [row.date?.value];
  if (!pending) dates.push(row.occurredDate, row.epistemic?.occurredDate);
  for (const date of dates) {
    if (typeof date !== "string") continue;
    if (pending && [row.targetDateText, row.epistemic?.targetDateText].includes(date)) continue;
    if (validDate(date)) return date;
    // Validate month/day independently of the story year, including February 29.
    if (/^\d\d-\d\d$/.test(date) && validDate("2000-" + date)) return date;
  }
  return "";
}

function statusLabel(resolution) {
  const status = resolution?.status ?? resolution;
  if (resolution?.evidenceInvalid) return "[待跟进]";
  if (["fulfilled", "completed", "realized", "confirmed"].includes(status)) return "[已落实]";
  if (["unfulfilled", "cancelled", "voided", "changed", "abandoned", "debunked"].includes(status))
    return "[已作废]";
  return "[待跟进]";
}

function formatRow(row, includeQuotes) {
  const ep = row.epistemic;
  const text = escapeMdLine(row.text) || escapeMdLine(row.summary);
  if (!text) return null;
  const pending = row.pending === true || row.status === "pending" || row.layer === "followup" ||
    [row.factKind, ep?.factKind].some(kind => kind && kind !== "fact");
  const date = journalDate(row, pending);
  const partial = date.length === 5 ? "（" + date.slice(0, 2) + "月" + date.slice(3) + "日）" : "";
  const target = escapeMdLine(ep?.targetDateText) || escapeMdLine(row.targetDateText);
  let line = "- " + partial + (pending ? statusLabel(row.resolution) + " " : "") + text;
  if (pending && target) line += "（约定时间：" + target + "）";
  if (includeQuotes) {
    for (const q of list(ep?.quotes ?? row.quotes).slice(0, 2)) {
      const quote = escapeMdLine(Array.from(safeText(q)).slice(0, 120).join(""));
      if (quote) line += "\n  > " + quote;
    }
  }
  return { day: partial ? "" : date, pending, line };
}

function renderRows(rows, prequel = false) {
  const groups = new Map();
  for (const { day, pending, line } of rows) {
    if (!groups.has(day)) groups.set(day, [[], []]);
    groups.get(day)[Number(pending)].push(line);
  }
  const out = [];
  let previous = "";
  const days = [...groups.keys()].filter(Boolean).sort();
  if (groups.has("")) days.push("");
  for (const day of days) {
    if (prequel) {
      if (day) out.push("### " + day);
      else if (previous) out.push("### 未标注日期");
    } else if (!day) out.push("## 未标注日期");
    else {
      if (previous.slice(0, 4) !== day.slice(0, 4)) out.push("## " + day.slice(0, 4) + "年");
      if (day.length >= 7 && previous.slice(0, 7) !== day.slice(0, 7)) out.push("### " + day.slice(5, 7) + "月");
      if (day.length === 10) out.push("#### " + day);
    }
    const [facts, followups] = groups.get(day);
    if (facts.length) out.push("**已发生事实**", facts.join("\n"));
    if (followups.length) out.push("**待跟进约定与伏笔**", followups.join("\n"));
    previous = day;
  }
  return out;
}

export function exportJournalMarkdown(db, options = {}) {
  const branch = options.branchId ?? activeBranchId(db);
  const registry = db.entityRegistry;
  const scoped = options.viewerEntityId != null;
  const viewer = scoped && resolveCanonicalEntityId(options.viewerEntityId, { ...registry?.aliasMap });
  const entities = Array.isArray(registry) ? registry : list(registry?.items);
  const name = scoped && entities.find(e => e?.id === viewer)?.name;

  function select(source, prequel) {
    const active = r => r && !r.retired && r.valid !== false &&
      ((prequel && !r.branchId) || (r.branchId ?? DEFAULT_BRANCH_ID) === branch);
    const rows = list(source?.records ?? source?.entries).filter(active);
    // Resolve lineage inside its own volume. Guard metadata must never become prose.
    const recordsById = new Map();
    if (scoped) {
      for (const r of [...rows, ...list(source?.guards).filter(active)]) {
        const key = r.id ?? Symbol();
        if (recordsById.has(key)) return []; // Ambiguous source identity.
        recordsById.set(key, r.prequelFloor == null ? r : { ...r, floor: r.prequelFloor });
      }
    }
    const result = [];
    for (const row of rows) {
      if ([row, row.epistemic].some(r => Array.isArray(r?.knownBy) && !r.knownBy.length)) continue;
      if (scoped) {
        if (!viewer || !canEntitySeeEntry(row, viewer, registry, { recordsById })) continue;
        // When both forms are present the shared checker prioritizes IDs.
        if (row.sources?.length && row.sourceFloors?.length &&
            !canEntitySeeEntry({ ...row, sources: [] }, viewer, registry, { recordsById })) continue;
      }
      const formatted = formatRow(row, options.includeQuotes === true);
      if (formatted) result.push(formatted);
    }
    return result;
  }

  const current = select(db, false);
  const prior = options.includePrequel === true
    ? list(options.prequelBundles).flatMap(b => select(b?.payload ?? b, true)) : [];
  const header = [
    "---",
    "title: " + escapeYamlScalar(safeText(options.title) || "今日说法"),
    // The caller supplies the clock for deterministic exports.
    "exported_at: " + escapeYamlScalar(options.exportedAt),
    "viewer: " + escapeYamlScalar(scoped ? safeText(name) || "角色视角" : "全览"),
    "record_count: " + (current.length + prior.length),
    "---",
  ];
  return [header.join("\n"), ...(prior.length ? ["## 前篇", ...renderRows(prior, true)] : []),
    ...renderRows(current)].join("\n\n") + "\n";
}
