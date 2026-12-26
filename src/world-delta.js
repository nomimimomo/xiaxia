export const PROJ_TAG_RE = /^\[SJ:PROJ:([A-Za-z0-9_:-]+)#([0-9a-f]{8})\]/;

/**
 * 同步 FNV-1a 32-bit 8-hex 内容哈希（零异步、微秒级）。
 */
export function hashProjContent(entry) {
  const keys = Array.isArray(entry?.keys) ? entry.keys : [];
  const payload = `${keys.join("\0")}\n${entry?.content ?? ""}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * 纯函数世界书条目级三向增量 Diff：
 * - 非 `[SJ:PROJ:...]` 用户自建词条按原引用 100% 透传不动；
 * - 哈希一致条目跳过更新并保留原 uid 与用户面板排序/开关；
 * - 仅变更或新增/废止条目触发变动。
 */
export function planWorldInfoDelta(existingEntriesObj, desiredProjItems) {
  const existingList = Object.values(existingEntriesObj ?? {});
  const desiredMap = new Map(
    (Array.isArray(desiredProjItems) ? desiredProjItems : []).map((item) => {
      const normalized = {
        ...item,
        keys: Array.isArray(item?.keys) ? item.keys : [],
        content: String(item?.content ?? ""),
      };
      const hash = hashProjContent(normalized);
      return [
        normalized.projKey,
        {
          ...normalized,
          hash,
          tag: `[SJ:PROJ:${normalized.projKey}#${hash}]`,
        },
      ];
    }),
  );

  const nextEntries = {};
  const matchedKeys = new Set();
  const stats = {
    added: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    userPreserved: 0,
  };
  let maxUid = -1;

  for (const raw of existingList) {
    if (!raw || typeof raw !== "object") continue;
    const uid = Number(raw.uid);
    if (Number.isFinite(uid) && uid > maxUid) maxUid = uid;
    const m = String(raw.comment ?? "").match(PROJ_TAG_RE);

    // 1. 用户自建词条：原样保留引用，绝不触碰
    if (!m) {
      nextEntries[uid] = raw;
      stats.userPreserved++;
      continue;
    }

    const [, projKey, oldHash] = m;
    const desired = desiredMap.get(projKey);

    // 2. 已废止的旧插件投影条：删除
    if (!desired) {
      stats.deleted++;
      continue;
    }

    matchedKeys.add(projKey);

    // 3. 哈希一致：零变更跳过，保留原 uid 与用户面板设置
    if (oldHash === desired.hash) {
      nextEntries[uid] = raw;
      stats.unchanged++;
      continue;
    }

    // 4. 哈希变更：仅原地更新内容与关键词，保留原 uid
    nextEntries[uid] = {
      ...raw,
      key: [...desired.keys],
      comment: `${desired.tag} ${desired.label ?? ""}`.trim(),
      content: desired.content,
    };
    stats.updated++;
  }

  // 5. 新增投影条：顺序分配 maxUid + 1
  for (const [projKey, desired] of desiredMap) {
    if (matchedKeys.has(projKey)) continue;
    const uid = ++maxUid;
    nextEntries[uid] = {
      uid,
      key: [...desired.keys],
      keysecondary: [],
      comment: `${desired.tag} ${desired.label ?? ""}`.trim(),
      content: desired.content,
      constant: Boolean(desired.constant),
      disable: false,
    };
    stats.added++;
  }

  const hasChanges = stats.added + stats.updated + stats.deleted > 0;
  return { hasChanges, stats, nextEntries };
}
