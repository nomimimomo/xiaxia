// Read native preset order and fish-noodle group metadata without editing either.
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
    return [
      {
        ...p,
        enabled: ref.enabled !== false,
        group: group?.name ?? "",
        groupId: group?.id ?? "",
        collapsed: !!group?.collapsed,
      },
    ];
  });
}
export function detectPromptIds(entries, kind) {
  const re =
    kind === "floor"
      ? /摘要|楼层记忆|summary/i
      : /总结|归档|月度|年度|consolidat|long.?term/i;
  return entries
    .filter((x) => !x.marker && re.test(x.name ?? ""))
    .map((x) => x.identifier);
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
  if (settings.promptOverrides?.[kind] !== undefined)
    return substitute(settings.promptOverrides[kind]);
  if (settings.promptMode === "builtin" || settings.promptMode === "custom")
    return substitute(settings[key]);
  const ids = kind === "floor" ? settings.promptIds : settings.archivePromptIds;
  if (!ids?.length)
    throw Error(
      kind === "floor"
        ? "预设中未识别到摘要条目，请在 API 与预设中选择"
        : "预设中未识别到总结条目，请在 API 与预设中选择",
    );
  return ids
    .map((id) => {
      const p = entries.find((x) => x.identifier === id);
      if (!p) throw Error("预设条目已删除：" + id);
      return substitute(settings.entryOverrides?.[id] ?? p.content);
    })
    .join("\n");
}
