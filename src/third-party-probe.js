import { NATIVE_SYS_TYPES } from "./external-hidden.js";

export function classifyHiddenFloorOwner(msg) {
  const extra = msg?.extra ?? {};
  if (extra.storyJournalHidden === true) return "story-journal";
  const key = Object.keys(extra).find(k => /hidden|hide/i.test(k) &&
    k !== "storyJournalHidden" && Boolean(extra[k]));
  if (key) return "external:" + key;
  if (msg?.is_system === true && !msg.is_user &&
      (NATIVE_SYS_TYPES.has(extra.type) || (!extra.type && !extra.api && !extra.model &&
       !msg.gen_started && !msg.name && !(msg.swipes?.length > 1)))) return "st-native";
  return "external-unspecified";
}

function bounds(rect) {
  if (!rect) return null;
  const left = rect.left ?? rect.x, top = rect.top ?? rect.y;
  const right = rect.right ?? left + rect.width, bottom = rect.bottom ?? top + rect.height;
  return [left, top, right, bottom].every(Number.isFinite) && right > left && bottom > top
    ? { left, top, right, bottom } : null;
}

export function classifyThirdPartyMounts(domDescriptors, journalRect) {
  const area = bounds(journalRect);
  return (Array.isArray(domDescriptors) ? domDescriptors : []).map(item => {
    const rect = bounds(item?.rect);
    const key = item?.owner ?? item?.extensionKey ?? item?.pluginId ?? item?.id;
    const owner = /^(story-journal|storyJournal|sj)(-|$)/.test(key) ? "story-journal"
      : key === "st-native" ? "st-native"
      : key ? "external:" + key : "external-unspecified";
    const overlaps = Boolean(area && rect && area.left < rect.right && area.right > rect.left &&
      area.top < rect.bottom && area.bottom > rect.top);
    return { owner, overlaps };
  });
}
