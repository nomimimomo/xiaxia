import { assertDiagnosticReportSafe } from "./diagnostics-export.js";

const prefixes = ["story-journal", "storyJournal", "sj", "st", "pixel", "book", "extension", "floating"];
const signature = value => typeof value === "string" && prefixes.find(p =>
  value === p || value.startsWith(p + "-") || value.startsWith(p + "_")) || null;
const datasetKeys = new Set(["id", "type", "role", "action", "plugin", "extension", "owner", "index", "name"]);
const parentIds = new Set(["body", "extensions_settings", "extensions_settings2", "top-settings-holder", "sheld", "chat"]);
const tags = new Set(["div", "span", "button", "aside", "section", "dialog", "a", "img", "canvas", "iframe", "input"]);

export function collectThirdPartyDomDescriptors(doc, win) {
  const rows = [];
  try {
    const nodes = doc?.querySelectorAll?.("body > *, #extensions_settings > *, #extensions_settings2 > *, #top-settings-holder > *");
    for (const el of nodes ?? []) {
      try {
        const style = win?.getComputedStyle?.(el);
        const box = el.getBoundingClientRect?.();
        const tag = el.tagName?.toLowerCase();
        if (!box || !style || !box.width || !box.height || style.visibility === "hidden") continue;
        const parent = el.parentElement;
        const rect = {};
        for (const key of ["left", "top", "width", "height"])
          rect[key] = Math.round(box[key] ?? (key === "left" ? box.x : box.y));
        if (!Object.values(rect).every(Number.isFinite)) continue;
        const parentId = parent?.id;
        rows.push({
          tag: tags.has(tag) ? tag : "other",
          parentId: parent === doc.body ? "body" : parentIds.has(parentId) ? parentId : null,
          idSignature: signature(el.id),
          classSignatures: [...new Set(Array.from(el.classList ?? [], signature).filter(Boolean))],
          datasetKeys: Object.keys(el.dataset ?? {}).filter(k => datasetKeys.has(k)),
          position: ["static", "fixed", "absolute", "relative", "sticky"].find(v => v === style.position) ?? null,
          zIndex: Number.isSafeInteger(Number(style.zIndex)) ? Number(style.zIndex) : null,
          rect,
        });
      } catch { /* Skip inaccessible nodes. */ }
    }
  } catch { /* No DOM or inaccessible document. */ }
  return rows;
}

export function assertNoSensitiveLeak(serializedJson) {
  if (typeof serializedJson !== "string" || !assertDiagnosticReportSafe(serializedJson).safe) return false;
  // Check decoded keys as well as values, including escaped separators.
  const stack = [JSON.parse(serializedJson)];
  while (stack.length) {
    const item = stack.pop();
    if (typeof item === "string" && /[\\/]|(?:secret|password|api[_-]?key|bearer\s|token\b|sk-)|@/i.test(item))
      return false;
    if (item && typeof item === "object")
      for (const [key, value] of Object.entries(item)) stack.push(key, value);
  }
  return true;
}
