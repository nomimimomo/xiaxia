import { cleanPlaceholder } from "./epistemic.js";

const avatar = value => String(value?.avatar ?? value ?? "").trim()
  .split(/[\\/]/).pop().normalize("NFKC").toLowerCase();
const groupKey = id => id === 0 || (typeof id === "string" ? !!id.trim() : !!id);

export function resolveGroupPresenceAndSpeaker(ctx = {}, settings = {}) {
  const groupId = [ctx.groupId, settings.groupId].find(groupKey) ?? null;
  const isGroupChat = groupId !== null || !!(ctx.isGroupChat || settings.isGroupChat);
  const raw = Object.hasOwn(settings, "activeSpeaker") ? settings.activeSpeaker :
    Object.hasOwn(ctx, "activeSpeaker") ? ctx.activeSpeaker : ctx.name2;
  const name = ["string","number"].includes(typeof raw) ? cleanPlaceholder(raw) : null;
  let activeSpeaker = name;
  if (isGroupChat && ((typeof raw === "number" && !Number.isFinite(raw)) ||
      /^(0|无|未指定|未设置|匿名|nan|[-?]+|\{\{.*\}\})$/i.test(name?.normalize("NFKC"))))
    activeSpeaker = null;
  const presentMembers = [], mutedMembers = [];
  if (!isGroupChat) {
    activeSpeaker = cleanPlaceholder(raw ?? ctx.name2);
    if (activeSpeaker) presentMembers.push(activeSpeaker);
  } else {
    const group = Array.isArray(ctx.groups) && ctx.groups.find(g =>
      groupId !== null && String(g?.id) === String(groupId));
    const disabled = new Set((Array.isArray(group?.disabled_members) ? group.disabled_members : []).map(avatar));
    const members = Array.isArray(group?.members) ? group.members : [];
    const seen = new Set();
    for (const member of members) {
      const key = avatar(member);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      (disabled.has(key) ? mutedMembers : presentMembers).push(member?.avatar ?? member);
      if (disabled.has(key) && member?.name && avatar(member.name) === avatar(activeSpeaker)) activeSpeaker = null;
    }
    if (disabled.size && activeSpeaker) {
      const who = avatar(activeSpeaker);
      const muted = key => disabled.has(key) || [...disabled].some(x => x.replace(/\.[^.]+$/, "") === key);
      if (muted(who) || (Array.isArray(ctx.characters) && ctx.characters.some(ch =>
        disabled.has(avatar(ch)) && avatar(ch?.name) === who))) activeSpeaker = null;
    }
  }
  return { isGroupChat, groupId, activeSpeaker, presentMembers, mutedMembers,
    failClosed: isGroupChat && !activeSpeaker };
}

// Read only the host fields needed for selection. Explicit empty speakers override name2.
export function journalPresence(j, ctx = j.context?.() ?? {}) {
  const settings = j.db?.settings ?? {};
  return resolveGroupPresenceAndSpeaker({
    groupId: [ctx.groupId, settings.groupId, j.groupId].find(groupKey),
    isGroupChat: ctx.isGroupChat || j.isGroupChat,
    groups: ctx.groups, characters: ctx.characters,
    activeSpeaker: Object.hasOwn(ctx, "activeSpeaker") ? ctx.activeSpeaker :
      Object.hasOwn(j, "activeSpeaker") ? j.activeSpeaker : ctx.name2,
  }, settings);
}
