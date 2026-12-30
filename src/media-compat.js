import { sha256Fallback } from "./crypto.js";

const KIND_LABELS = {
  image: "图片",
  audio: "音频",
  video: "视频",
  file: "附件",
};

function classifyItem(item, fallbackKind = "file") {
  if (typeof item === "string") {
    const s = item.trim();
    if (!s) return null;
    if (/^data:image\/|\.(?:png|jpe?g|webp|gif|avif|bmp)(?:[?#]|$)/i.test(s)) return { kind: "image", raw: s, meta: "image" };
    if (/^data:audio\/|\.(?:mp3|wav|ogg|m4a|flac|opus)(?:[?#]|$)/i.test(s)) return { kind: "audio", raw: s, meta: "audio" };
    if (/^data:video\/|\.(?:mp4|webm|mov|mkv)(?:[?#]|$)/i.test(s)) return { kind: "video", raw: s, meta: "video" };
    return { kind: fallbackKind, raw: s, meta: fallbackKind };
  }
  if (!item || typeof item !== "object") return null;
  const rawType = String(item.type ?? item.media_type ?? item.mime ?? item.mimeType ?? "").trim().toLowerCase();
  const payload = String(item.url ?? item.data ?? item.path ?? item.name ?? item.title ?? "").trim();
  if (!rawType && !payload) return null;
  let kind = fallbackKind;
  if (rawType.includes("image") || /^data:image\//i.test(payload)) kind = "image";
  else if (rawType.includes("audio") || /^data:audio\//i.test(payload)) kind = "audio";
  else if (rawType.includes("video") || /^data:video\//i.test(payload)) kind = "video";
  else if (/\.(?:png|jpe?g|webp|gif|avif|bmp)(?:[?#]|$)/i.test(payload)) kind = "image";
  else if (/\.(?:mp3|wav|ogg|m4a|flac|opus)(?:[?#]|$)/i.test(payload)) kind = "audio";
  else if (/\.(?:mp4|webm|mov|mkv)(?:[?#]|$)/i.test(payload)) kind = "video";
  const extMatch = payload.split(/[?#]/, 1)[0].match(/\.([a-z0-9]{1,8})$/i);
  const safeMime = /^(?:image|audio|video|application|text)\/[a-z0-9.+-]{1,32}$/i.test(rawType) ? rawType : "";
  const safeMeta = safeMime || (extMatch ? extMatch[1].toLowerCase() : kind);
  return { kind, raw: payload || rawType, meta: safeMeta };
}

function collectAttachments(extra) {
  if (!extra || typeof extra !== "object") return [];
  const items = [];
  if (Array.isArray(extra.media)) {
    for (const m of extra.media) {
      const info = classifyItem(m, "file");
      if (info) items.push(info);
    }
  }
  if (Array.isArray(extra.files)) {
    for (const f of extra.files) {
      const info = classifyItem(f, "file");
      if (info) items.push(info);
    }
  }
  if (!items.length && typeof extra.image === "string" && extra.image.trim()) {
    const info = classifyItem(extra.image, "image");
    if (info) items.push(info);
  }
  return items;
}

export function hasValidAttachments(extra) {
  return collectAttachments(extra).length > 0;
}

export function buildMediaPlaceholder(extra) {
  const items = collectAttachments(extra);
  if (!items.length) return "";
  const counts = new Map();
  for (const { kind } of items) {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts = [];
  for (const kind of ["image", "audio", "video", "file"]) {
    const n = counts.get(kind) ?? 0;
    if (n > 0) parts.push(`[${KIND_LABELS[kind]}×${n}]`);
  }
  return parts.join(" ");
}

export function buildMediaFingerprint(extra) {
  const items = collectAttachments(extra);
  if (!items.length) return "";
  const tokens = items.map(
    ({ kind, meta, raw }) => `${kind}:${meta}:${sha256Fallback(raw).slice(0, 12)}`,
  );
  return sha256Fallback(tokens.join("|")).slice(0, 12);
}
