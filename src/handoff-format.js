import { estimateTokensConservative } from "./entity-registry.js";
import { blockedArchive, normalizeKnownBy } from "./epistemic-partition.js";
import { isIsoDate } from "./epistemic.js";

export const estimateTokens = estimateTokensConservative;

function field(value) {
  return String(Array.isArray(value) ? value.join("、") : value ?? "")
    .replace(/\s+/g, " ").trim().replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// Without a speaker option, callers supply their already authorized selection.
// When both ACLs exist, never widen one using the other (or participants).
function audience(entry, options) {
  const layers = [entry, entry.epistemic].filter(Boolean);
  let names, labels;
  for (const layer of layers) {
    if (blockedArchive(layer) || layer.blockedArchive || layer.dirtyReason === "epistemic_downgrade"
        || layer.valid === false || layer.displayOnly) return null;
    if (!Object.hasOwn(layer, "knownBy")) continue;
    const allowed = new Set(normalizeKnownBy(layer.knownBy));
    if (!allowed.size) return null;
    if (!labels) {
      labels = new Map();
      for (const label of layer.knownBy) {
        const [id] = normalizeKnownBy([label]);
        if (id && !labels.has(id)) labels.set(id, field(label).replaceAll("]", "］"));
      }
    }
    names = (names ?? [...labels.keys()]).filter(name => allowed.has(name));
    if (!names.length) return null;
  }
  if (!names && layers.some(x => x.restricted || x.scopeKind === "restricted")) return null;
  for (const key of ["activeSpeakerId", "speaker", "speakerId"]) {
    if (!Object.hasOwn(options, key)) continue;
    const [id] = normalizeKnownBy([options[key]]);
    if (!id || (names && !names.includes(id))) return null;
  }
  return names?.map(name => labels.get(name)).join(",") ?? "*";
}

const uncertain = new Set(["promise", "plan", "rumor", "wish", "prediction"]);

// Preserve caller order. An undated row must not inherit a preceding date.
export function formatGroupedEntries(entries, options = {}) {
  const lines = [];
  let lastDate = "", lastLoc = "";
  for (const row of entries ?? []) {
    if (!row || typeof row !== "object") continue;
    const known = audience(row, options);
    if (!known) continue;
    const text = field(row.summary ?? row.text ?? row.content);
    if (!text) continue;
    const fact = row.factKind === "fact" && !uncertain.has(row.kind)
      && !uncertain.has(row.epistemic?.factKind) && !row.pending && row.status !== "pending";
    const date = [fact && row.occurredDate, row.toldDate, row.date].find(isIsoDate) ?? "";
    if (date !== lastDate) {
      lines.push("@" + (date || "?"));
      lastDate = date;
    }
    const loc = field(row.location ?? row.place ?? row.loc);
    const prefix = options.isGroupChat ? "[k:" + field(known) + "]" : "";
    const place = loc === lastLoc ? "" : (loc || "?") + "|";
    lines.push((fact ? "" : "?") + prefix + place + text);
    lastLoc = loc;
  }
  return lines.join("\n");
}

export function buildCompactHandoff(options = {}) {
  return [
    ["story_journal", options.journal],
    ["recalled_memories", options.recalled],
    ["prequel_memories", options.prequel],
  ].map(([tag, entries]) => {
    const body = formatGroupedEntries(entries, options);
    return body ? "<" + tag + ">\n" + body + "\n</" + tag + ">" : "";
  }).filter(Boolean).join("\n");
}
