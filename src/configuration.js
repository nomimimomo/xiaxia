import * as M from "./model.js";
import { presetEntries, detectPromptIds, inferRule } from "./presets.js";
const el = (tag, text) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  return n;
};
const disclosure = (p, title) => {
  const d = el("details");
  d.append(el("summary", title));
  p.append(d);
  return d;
};
export function summaryConfiguration(ui, p) {
  const j = ui.j,
    s = j.db.settings,
    box = el("section");
  p.append(box);
  box.append(el("h2", "摘要方式与显示"));
  const mode = ui.select(box, "摘要方式", s.summaryMode, [
    ["extract", "正文提取（不额外调用 API）"],
    ["auto", "自动摘要（每次正文完成后调用 API）"],
    ["manual", "手动摘要（由整理任务发起）"],
  ]);
  const display = ui.field(box, "界面显示多少层摘要", s.displayCount, "number");
  display.min = "1";
  display.max = "1000";
  box.append(
    el(
      "small",
      "显示层数只影响手账阅读，不删除记录，也不改变模型上下文。自动摘要会使用下方「连接与保存」中选择的连接。",
    ),
  );
  ui.button(box, "保存摘要方式与显示", () =>
    j.change(() => {
      const n = Number(display.value);
      if (!Number.isSafeInteger(n) || n < 1 || n > 1000)
        throw Error("显示层数须在 1–1000 之间");
      s.summaryMode = mode.value;
      s.autoExtract = mode.value === "extract";
      s.displayCount = n;
    }, "摘要方式与显示"),
  );
}
export function configuration(ui, p) {
  const j = ui.j,
    s = j.db.settings,
    fields = {};
  p.append(el("h2", "API 与预设"));
  let profiles = [];
  try {
    profiles = j
      .context()
      .ConnectionManagerRequestService.getSupportedProfiles();
  } catch {}
  fields.profile = ui.select(p, "摘要与总结连接", s.profile, [
    ["", "跟随当前酒馆 API"],
    ...profiles.map((x) => [x.id, x.name]),
  ]);
  fields.presetApi = ui.select(p, "预设类型", s.presetApi ?? "", [
    ["", "当前 API"],
    ["openai", "Chat Completion"],
    ["textgenerationwebui", "Text Completion"],
    ["kobold", "Kobold"],
    ["novel", "NovelAI"],
  ]);
  const holder = el("div");
  p.append(holder);
  let selectedPreset,
    selectedMode = s.promptMode,
    entries = [],
    floorIds = new Set(s.promptIds),
    archiveIds = new Set(s.archivePromptIds ?? []),
    overrides = { ...(s.promptOverrides ?? {}) },
    localRule,
    entryEdits = { ...(s.entryOverrides ?? {}) };
  const renderPreset = () => {
    holder.replaceChildren();
    const pm = j
      .context()
      .getPresetManager(fields.presetApi.value || undefined);
    const names = pm?.getAllPresets?.() ?? [];
    const preset = ui.select(
      holder,
      "酒馆已有预设",
      s.promptMode === "preset" ? s.preset : "",
      [["", "跟随当前预设"], ...names.map((x) => [x, x])],
    );
    const content = el("div");
    holder.append(content);
    const load = (reset = false) => {
      content.replaceChildren();
      selectedMode = preset.value ? "preset" : "follow";
      selectedPreset = preset.value || pm?.getSelectedPresetName?.();
      const current = j.context().chatCompletionSettings;
      const raw =
        !preset.value &&
        (!fields.presetApi.value ||
          fields.presetApi.value === j.context().mainApi) &&
        j.context().mainApi === "openai" &&
        Array.isArray(current?.prompts)
          ? current
          : pm?.getCompletionPresetByName?.(selectedPreset);
      entries = presetEntries(raw, j.context().characterId);
      if (reset || !floorIds.size)
        floorIds = new Set(detectPromptIds(entries, "floor"));
      if (reset || !archiveIds.size)
        archiveIds = new Set(detectPromptIds(entries, "archive"));
      if (reset) {
        overrides = {};
        entryEdits = {};
        for (const key of ui.drafts.keys())
          if (key.startsWith(ui.view + ":")) ui.drafts.delete(key);
      }
      localRule = inferRule(entries, j.src.slice(-50));
      content.append(
        el(
          "p",
          entries.length
            ? `已读取 ${entries.length} 条，保持酒馆原顺序。勾选用途，点开条目可阅读；修改只保存在插件。`
            : "当前预设没有可读取的条目；可在下面编辑插件提示词。",
        ),
      );
      const search = ui.field(content, "搜索预设条目", "");
      const list = el("div");
      list.className = "sj-preset-list";
      content.append(list);
      let previous, group;
      for (const item of entries) {
        const key = item.groupId || "ungrouped";
        if (key !== previous) {
          group = el("details");
          group.className = "sj-preset-group";
          group.open = !item.collapsed;
          group.append(el("summary", item.group || "未分组条目"));
          list.append(group);
          previous = key;
        }
        const row = el("div");
        row.className = "sj-preset-row";
        row.dataset.recordId = selectedPreset + ":" + item.identifier;
        row.dataset.search = (
          (item.name ?? "") +
          " " +
          item.content
        ).toLowerCase();
        const name = el("details");
        name.append(
          el(
            "summary",
            `${item.enabled ? "●" : "○"} ${item.name || item.identifier}`,
          ),
          el("pre", item.content),
        );
        row.append(name);
        ui.button(name, "编辑插件副本", () => {
          const input = ui.field(
            name,
            (item.name || item.identifier) + "（插件副本）",
            entryEdits[item.identifier] ?? item.content,
            "textarea",
          );
          input.oninput = () => {
            entryEdits[item.identifier] = input.value;
          };
        });
        const f = ui.field(
            row,
            "摘要",
            floorIds.has(item.identifier),
            "checkbox",
          ),
          a = ui.field(
            row,
            "总结",
            archiveIds.has(item.identifier),
            "checkbox",
          );
        f.onchange = () =>
          f.checked
            ? floorIds.add(item.identifier)
            : floorIds.delete(item.identifier);
        a.onchange = () =>
          a.checked
            ? archiveIds.add(item.identifier)
            : archiveIds.delete(item.identifier);
        group.append(row);
      }
      search.oninput = () => {
        for (const row of list.querySelectorAll(".sj-preset-row"))
          row.hidden = !row.dataset.search.includes(search.value.toLowerCase());
        for (const g of list.children) {
          g.hidden = ![...g.querySelectorAll(".sj-preset-row")].some(
            (r) => !r.hidden,
          );
          if (search.value) g.open = true;
        }
      };
      const edits = disclosure(content, "插件提示词与提取预览");
      const join = (ids) =>
        entries
          .filter((x) => ids.has(x.identifier))
          .map((x) => entryEdits[x.identifier] ?? x.content)
          .join("\n");
      for (const [kind, label, ids, fallback] of [
        ["floor", "楼层摘要提示词", floorIds, s.prompt],
        ["month", "总结提示词", archiveIds, s.monthPrompt],
        ["year", "年度总结提示词", archiveIds, s.yearPrompt],
      ]) {
        const initial = overrides[kind] ?? (join(ids) || fallback);
        const input = ui.field(edits, label, initial, "textarea");
        input.oninput = () => {
          overrides[kind] = input.value;
        };
        ui.button(edits, "重新拉取" + label, () => {
          input.value = join(ids) || fallback;
          delete overrides[kind];
        });
      }
      const result = el(
        "p",
        localRule
          ? "已从预设识别摘要标签：<" + localRule.tag + ">"
          : "未能唯一识别摘要格式；不会猜测提取。可展开手动校正。",
      );
      edits.append(result);
      const sample = ui.field(
        edits,
        "预览原始楼层",
        j.src.at(-1)?.index ?? 0,
        "number",
      );
      ui.button(edits, "测试自动提取规则", () => {
        const source = j.src.find((x) => x.index === Number(sample.value));
        if (!source) throw Error("楼层不存在");
        if (!localRule) throw Error("格式有歧义或不受支持，请校正");
        result.textContent = M.extract(source.raw, localRule);
      });
      const correction = disclosure(edits, "手动校正规则（仅识别失败时需要）"),
        type = ui.select(correction, "格式", localRule?.type ?? j.rule().type, [
          ["tag", "标签"],
          ["markers", "起止标记"],
          ["regex", "正则"],
        ]);
      const old = localRule ?? j.rule(),
        tag = ui.field(correction, "标签名称", old.tag ?? ""),
        start = ui.field(correction, "起始标记", old.start ?? ""),
        end = ui.field(correction, "结束标记", old.end ?? ""),
        pattern = ui.field(correction, "正则", old.pattern ?? ""),
        capture = ui.field(correction, "捕获组", old.group ?? 1, "number");
      ui.button(correction, "采用校正规则", () => {
        localRule = {
          type: type.value,
          tag: tag.value,
          start: start.value,
          end: end.value,
          pattern: pattern.value,
          group: Number(capture.value),
          multiple: "review",
          version: 1,
          manual: true,
        };
        if (type.value === "regex") new RegExp(pattern.value);
        result.textContent = "已校正，保存连接与预设后生效";
      });
    };
    preset.onchange = () => load(true);
    load();
  };
  fields.presetApi.onchange = () => {
    floorIds.clear();
    archiveIds.clear();
    overrides = {};
    renderPreset();
  };
  renderPreset();
  const budgets = disclosure(p, "请求预算与批处理");
  for (const [key, label] of [
    ["batch", "每批最多楼层"],
    ["inputBudget", "请求输入 Token 预算"],
    ["outputBudget", "输出 Token 上限"],
  ])
    fields[key] = ui.field(budgets, label, s[key], "number");
  ui.button(p, "保存连接与预设", () =>
    j.change(() => {
      s.profile = fields.profile.value;
      s.presetApi = fields.presetApi.value;
      s.preset = selectedPreset ?? "";
      s.promptMode = entries.length ? selectedMode : "custom";
      s.promptIds = [...floorIds];
      s.archivePromptIds = [...archiveIds];
      s.promptOverrides = overrides;
      s.entryOverrides = entryEdits;
      if (selectedMode === "follow")
        s.activePromptPresetKey =
          (j.context().mainApi ?? "current") + ":" + selectedPreset;
      for (const key of ["batch", "inputBudget", "outputBudget"]) {
        const n = Number(fields[key].value);
        if (!Number.isSafeInteger(n) || n < 1)
          throw Error("请求参数须为正整数");
        s[key] = key === "batch" ? Math.min(n, 50) : n;
      }
      if (localRule) {
        const key = (j.context().mainApi ?? "current") + ":" + selectedPreset;
        s.rules[key] = {
          ...localRule,
          version: (s.rules[key]?.version ?? 0) + 1,
        };
      }
    }, "连接与预设"),
  );
  p.append(el("h2", "保存与上下文"));
  const mode = ui.select(p, "保存和插入方式", s.deliveryMode ?? "independent", [
    ["independent", "插件独立保存 · 直接插入聊天上下文"],
    ["world", "User 世界书 · 酒馆原生插入"],
    ["note", "作者注释 · 酒馆原生插入"],
  ]);
  const world = ui.field(p, "User 世界书名称", s.worldName ?? "");
  const depth = ui.field(p, "独立保存：插入深度", s.depth, "number");
  const role = ui.select(p, "独立保存：角色", String(s.role), [
    ["0", "System"],
    ["1", "User"],
    ["2", "Assistant"],
  ]);
  const enabled = ui.field(p, "向模型提供剧情记忆", s.inject, "checkbox"),
    budget = ui.field(p, "记忆 Token 预算", s.budget, "number");
  const help = el("p");
  p.append(help);
  const updateMode = () => {
    world.parentElement.hidden = mode.value !== "world";
    depth.parentElement.hidden = role.parentElement.hidden =
      mode.value !== "independent";
    help.textContent =
      mode.value === "independent"
        ? "完整手账随当前聊天存档保存在酒馆服务器，直接按所设深度插入。"
        : mode.value === "world"
          ? "只管理本手账的专属条目，深度和角色在酒馆世界书中设置。完整来源档案保留在聊天存档。"
          : "只更新作者注释中的专属区域，深度、角色与插入频率在酒馆作者注释中设置。完整来源档案保留在聊天存档。";
  };
  mode.onchange = updateMode;
  updateMode();
  ui.button(p, "保存并应用保存方式", () =>
    j.change(async () => {
      if (mode.value === "world" && !world.value.trim())
        throw Error("请填写 User 世界书名称");
      s.deliveryMode = mode.value;
      s.worldName = world.value.trim();
      s.injectMode = "slot";
      s.inject = enabled.checked;
      for (const [key, input] of [
        ["depth", depth],
        ["budget", budget],
      ]) {
        const n = Number(input.value);
        if (!Number.isSafeInteger(n) || n < 0)
          throw Error("深度和预算须为非负整数");
        s[key] = n;
      }
      s.role = Number(role.value);
    }, "保存与上下文"),
  );
  const advanced = disclosure(p, "记忆整理与原文保护");
  const more = {};
  const position = ui.select(advanced, "独立插入位置", String(s.position), [
    ["1", "Chat History"],
    ["0", "After Story String"],
    ["2", "Before Story String"],
  ]);
  const excluded = ui.field(
    advanced,
    "排除非剧情楼层（逗号分隔）",
    j.src
      .filter((x) => s.excludedSourceIds?.includes(x.id))
      .map((x) => x.index)
      .join(","),
  );
  for (const [key, label] of [
    ["window", "模型保留多少层完整正文"],
    ["remind", "待处理多少层时提醒"],
    ["monthAge", "月份归档承接距离（月）"],
    ["yearAge", "年份归档承接距离（月）"],
    ["anniversaryDays", "临近重要日期范围（天）"],
  ])
    more[key] = ui.field(advanced, label, s[key], "number");
  for (const [key, label] of [
    ["autoHide", "保存核验后自动隐藏旧正文"],
    ["autoMetabolism", "有归档承接后自动清理普通旧细节"],
    ["injectFloors", "提供近期摘要"],
    ["injectMonths", "提供月份总结"],
    ["injectYears", "提供年份总结"],
    ["injectEvents", "提供重要事件"],
    ["anniversaryInject", "提供临近重要日期"],
  ])
    more[key] = ui.field(advanced, label, s[key], "checkbox");
  for (const [key, label] of [
    ["timeAnchor", "已知剧情日期锚点"],
    ["timeTag", "状态栏日期标签"],
    ["timePattern", "状态栏日期正则"],
    ["keepTag", "正文标签（留空读取全文）"],
    ["excludeTags", "排除辅助标签（逗号分隔）"],
  ])
    more[key] = ui.field(advanced, label, s[key]);
  ui.button(advanced, "保存记忆与原文设置", () =>
    j.change(() => {
      for (const [key, input] of Object.entries(more)) {
        if (input.type === "checkbox") s[key] = input.checked;
        else if (input.type === "number") {
          const n = Number(input.value);
          if (!Number.isSafeInteger(n) || n < 0) throw Error("请输入非负整数");
          s[key] = n;
        } else s[key] = input.value;
      }
      s.position = Number(position.value);
      s.excludedSourceIds = excluded.value
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)
        .map((index) => {
          const source = j.src.find((x) => String(x.index) === index);
          if (!source) throw Error("排除楼层无效：" + index);
          return source.id;
        });
      if (s.timeAnchor && !M.dateInfo(s.timeAnchor).value)
        throw Error("日期锚点无效");
      if (s.timePattern) new RegExp(s.timePattern);
    }, "记忆与原文设置"),
  );
  const transfer = disclosure(p, "备份、导入与恢复");
  ui.transfer(transfer);
  const diagnostics = disclosure(p, "诊断与日志");
  ui.diagnostics(diagnostics);
}
