// Read native SillyTavern preset order and fish-noodle group metadata without editing either.

const FLOOR_RE = /摘要|楼层记忆|summary/i;
const ARCHIVE_RE = /总结|归档|月度|年度|consolidat|long.?term/i;

export function listAvailablePresets(ctx) {
  const pm = ctx?.getPresetManager?.();
  const names = pm?.getAllPresets?.();
  const selected = pm?.getSelectedPresetName?.() ?? "";
  return {
    selected,
    names: Array.isArray(names) ? names.filter(Boolean) : [],
  };
}

export function presetEntries(preset, characterId = 100001) {
  const prompts = preset?.prompts ?? [];
  const orders = preset?.prompt_order ?? [];
  const order =
    orders.find((x) => String(x.character_id) === String(characterId))?.order ??
    orders.find((x) => String(x.character_id) === "100001")?.order ??
    orders[0]?.order;
  const byId = new Map(prompts.map((x) => [x.identifier, x]));
  const refs =
    order ?? prompts.map((x) => ({ identifier: x.identifier, enabled: true }));
  const grouping = preset?.extensions?.baibaiToolkit?.presetPromptGroups;
  const groups = new Map((grouping?.groups ?? []).map((x) => [x.id, x]));
  const seen = new Set();
  return refs.flatMap((ref) => {
    const p = byId.get(ref.identifier);
    if (!p || seen.has(p.identifier)) return [];
    seen.add(p.identifier);
    const group = groups.get(grouping?.prompts?.[p.identifier]?.groupId);
    const roleKind = classifyPresetEntry(p);
    return [
      {
        ...p,
        enabled: ref.enabled !== false,
        group: group?.name ?? "",
        groupId: group?.id ?? "",
        collapsed: !!group?.collapsed,
        taskRole: roleKind,
      },
    ];
  });
}

export function classifyPresetEntry(entry) {
  if (!entry || entry.marker) return "shared";
  const name = String(entry.name ?? "");
  const isFloor = FLOOR_RE.test(name);
  const isArchive = ARCHIVE_RE.test(name);
  if (isFloor && !isArchive) return "floor";
  if (isArchive && !isFloor) return "archive";
  return "shared";
}

export function detectPromptIds(entries, kind) {
  const re = kind === "floor" ? FLOOR_RE : ARCHIVE_RE;
  const matched = entries.filter((x) => !x.marker && re.test(x.name ?? ""));
  const enabled = matched.filter((x) => x.enabled !== false);
  const pool = enabled.length ? enabled : matched;
  // For floor summary prompts, avoid mixing duplicate versions by preferring enabled entries;
  // if multiple versions are still enabled with the same role, keep the active latest/clean set
  // and expose findDuplicateFloorPrompts() for explicit user cleanup in settings.
  return pool.map((x) => x.identifier);
}

export function findDuplicateFloorPrompts(entries, selectedIds = null) {
  const enabledSet = selectedIds ? new Set(selectedIds) : null;
  const floorEntries = entries.filter((e) => {
    if (!e || e.marker) return false;
    const role = e.taskRole ?? classifyPresetEntry(e);
    if (role !== "floor") return false;
    return enabledSet ? enabledSet.has(e.identifier) : e.enabled !== false;
  });
  return floorEntries.length > 1 ? floorEntries : [];
}

export function deduplicateFloorPromptIds(selectedIds, entries, keepId = null) {
  const dups = findDuplicateFloorPrompts(entries, selectedIds);
  if (dups.length <= 1) return [...(selectedIds ?? [])];
  const preferred =
    (keepId && dups.find((x) => x.identifier === keepId)) ||
    dups.find((x) => x.enabled !== false) ||
    dups[0];
  const drop = new Set(
    dups.filter((x) => x.identifier !== preferred.identifier).map((x) => x.identifier),
  );
  return (selectedIds ?? []).filter((id) => !drop.has(id));
}

export function defaultSelectedPromptIds(entries) {
  return [
    ...new Set([
      ...detectPromptIds(entries, "floor"),
      ...detectPromptIds(entries, "archive"),
    ]),
  ];
}

export function enabledPresetIds(settings, entries = []) {
  if (Array.isArray(settings?.selectedPromptIds)) {
    return new Set(settings.selectedPromptIds);
  }
  const merged = [
    ...(settings?.promptIds ?? []),
    ...(settings?.archivePromptIds ?? []),
  ];
  if (merged.length) return new Set(merged);
  return new Set(defaultSelectedPromptIds(entries));
}

export function selectPromptIdsForKind(settings, entries, kind) {
  const isFloor = kind === "floor";
  if (Array.isArray(settings?.selectedPromptIds) && settings.selectedPromptIds.length) {
    const selected = new Set(settings.selectedPromptIds);
    const byOrder = entries.filter((e) => selected.has(e.identifier));
    // Shared entries apply to both tasks; floor-only and archive-only entries are mutually exclusive.
    const matched = byOrder.filter((e) => {
      const role = e.taskRole ?? classifyPresetEntry(e);
      if (role === "shared") return true;
      return isFloor ? role === "floor" : role === "archive";
    });
    return matched.map((e) => e.identifier);
  }
  return isFloor ? (settings?.promptIds ?? []) : (settings?.archivePromptIds ?? []);
}

export function presetGroups(entries, enabledSet) {
  const enabled = enabledSet instanceof Set ? enabledSet : new Set(enabledSet ?? []);
  const segments = [];
  let current = null;
  for (const item of entries) {
    const key = item.groupId || "ungrouped";
    if (!current || current.key !== key) {
      current = {
        key,
        id: item.groupId || "",
        name: item.group || "未分组条目",
        collapsed: !!item.collapsed,
        items: [],
      };
      segments.push(current);
    }
    current.items.push({
      ...item,
      selected: enabled.has(item.identifier),
    });
  }
  for (const seg of segments) {
    const selectable = seg.items.filter((x) => !x.marker);
    seg.allEnabled =
      selectable.length > 0 && selectable.every((x) => x.selected);
    seg.someEnabled = selectable.some((x) => x.selected);
  }
  return segments;
}

export function togglePresetGroup(enabledIds, entries, groupKey, enabled) {
  const next = new Set(enabledIds ?? []);
  for (const item of entries) {
    if (item.marker) continue;
    const key = item.groupId || "ungrouped";
    if (key !== groupKey && item.groupId !== groupKey) continue;
    if (enabled) next.add(item.identifier);
    else next.delete(item.identifier);
  }
  return [...next];
}

export function inferRule(entries, sources = []) {
  const relevant = entries.filter((x) =>
    /摘要|summary/i.test((x.name ?? "") + " " + x.content),
  );
  const candidates = new Map();
  for (const p of relevant) {
    const text = String(p.content ?? "");
    const details =
      /<details[^>]*>\s*<summary[^>]*>[^<]*(?:摘要|summary)[^<]*<\/summary>/i.test(
        text,
      );
    if (details) {
      const pattern =
        "<details[^>]*>\\s*<summary[^>]*>[^<]*(?:摘要|summary)[^<]*<\\/summary>([\\s\\S]*?)<\\/details>";
      const regex = new RegExp(pattern, "i");
      candidates.set("details-summary", {
        type: "regex",
        pattern,
        flags: "i",
        group: 1,
        multiple: "review",
        version: 1,
        automatic: true,
        score: sources.filter((s) => regex.test(s.raw)).length * 10 + 6,
      });
    }
    for (const match of text.matchAll(/<([\w\u4e00-\u9fff-]+)(?:\s[^>]*)?>/g)) {
      const tag = match[1];
      if (details && tag.toLowerCase() === "summary") continue;
      if (/think|正文|content|details|thinking|analysis/i.test(tag)) continue;
      const named = /摘要|summary|memory|记忆/i.test(tag);
      const context = text.slice(
        Math.max(0, match.index - 35),
        match.index + match[0].length + 35,
      );
      if (!named && !/摘要|summary/i.test(context)) continue;
      const hits = sources.filter((s) =>
        new RegExp(
          "<" + tag + "(?:\\s[^>]*)?>[\\s\\S]+?<\\/" + tag + "\\s*>",
          "i",
        ).test(s.raw),
      ).length;
      candidates.set(tag, {
        type: "tag",
        tag,
        group: 1,
        multiple: "review",
        version: 1,
        automatic: true,
        score: hits * 10 + (named ? 5 : 1),
      });
    }
  }
  const ranked = [...candidates.values()].sort((a, b) => b.score - a.score);
  if (!ranked.length || (ranked[1] && ranked[0].score === ranked[1].score))
    return null;
  const { score, ...rule } = ranked[0];
  return rule;
}

export function promptText(settings, entries, kind, substitute = (x) => x) {
  const key =
    kind === "floor"
      ? "prompt"
      : kind === "year"
        ? "yearPrompt"
        : "monthPrompt";
  const override = settings.promptOverrides?.[kind];
  if (typeof override === "string" && override.trim())
    return substitute(override);
  if (settings.promptMode === "builtin" || settings.promptMode === "custom")
    return substitute(settings[key] ?? "");
  const ids = selectPromptIdsForKind(settings, entries, kind);
  if (!ids?.length) {
    if (typeof settings[key] === "string" && settings[key].trim() && !entries?.length) {
      return substitute(settings[key]);
    }
    throw Error(
      kind === "floor"
        ? "预设中未识别到摘要条目，请在 API 与预设中选择"
        : "预设中未识别到总结条目，请在 API 与预设中选择",
    );
  }
  return ids
    .map((id) => {
      const p = entries.find((x) => x.identifier === id);
      if (!p) throw Error("预设条目已删除：" + id);
      return substitute(settings.entryOverrides?.[id] ?? p.content);
    })
    .join("\n");
}
