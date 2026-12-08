import * as M from "./model.js";
import {
  presetEntries,
  defaultSelectedPromptIds,
  enabledPresetIds,
  presetGroups,
  togglePresetGroup,
  findDuplicateFloorPrompts,
  deduplicateFloorPromptIds,
  inferRule,
} from "./presets.js";
import { mirrorWorld, worldBackup } from "./mirrors.js";
import { E, disclosure, switchRow } from "./ui-dom.js";

function radioOption(parent, name, value, label, checked, onChange) {
  const row = E("label", undefined, "sj-radio-row");
  const input = E("input");
  input.type = "radio";
  input.name = name;
  input.value = value;
  input.checked = !!checked;
  input.onchange = () => {
    if (input.checked) onChange(value);
  };
  row.append(input, document.createTextNode(label));
  parent.append(row);
  return input;
}

function makeSwitchButton(checked, ariaLabel, onToggle) {
  const btn = E("button");
  btn.type = "button";
  btn.setAttribute("role", "switch");
  btn.setAttribute("aria-checked", String(!!checked));
  btn.setAttribute("aria-label", ariaLabel);
  btn.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const next = btn.getAttribute("aria-checked") !== "true";
    btn.setAttribute("aria-checked", String(next));
    onToggle(next);
  };
  return btn;
}

export function configuration(ui, p) {
  const j = ui.j,
    s = j.db.settings;

  // =========================================================================
  // 1. API 与预设（API 明确二选一 + 直接读酒馆预设 + 单开关 + 分组总开关 + 整体可折叠）
  // =========================================================================
  const apiSection = E("section");
  apiSection.append(E("h2", "API 与预设"));

  let apiMode = s.apiMode ?? (s.profile ? "profile" : "follow");
  const connInfo = j.listConnections();
  let selectedProfile = s.profile ?? "";

  const apiModeGroup = E("div", undefined, "sj-radio-group");
  apiModeGroup.append(E("small", "摘要与总结使用的连接"));
  const profileHolder = E("div", undefined, "sj-sub-panel");

  const syncProfileVisibility = () => {
    profileHolder.hidden = apiMode !== "profile";
  };

  radioOption(
    apiModeGroup,
    "sj-api-mode",
    "follow",
    "跟随当前酒馆 API",
    apiMode === "follow",
    (v) => {
      apiMode = v;
      syncProfileVisibility();
    },
  );
  radioOption(
    apiModeGroup,
    "sj-api-mode",
    "profile",
    "使用独立 API（酒馆连接管理器方案）",
    apiMode === "profile",
    (v) => {
      apiMode = v;
      syncProfileVisibility();
    },
  );
  apiSection.append(apiModeGroup);

  if (connInfo.profiles.length) {
    if (
      selectedProfile &&
      !connInfo.profiles.some((x) => x.id === selectedProfile)
    ) {
      selectedProfile = "";
    }
    const profileSelect = ui.select(
      profileHolder,
      "选择独立连接配置",
      selectedProfile,
      [
        ["", "请选择独立连接"],
        ...connInfo.profiles.map((x) => [
          x.id,
          x.model ? `${x.name}（${x.model}）` : x.name,
        ]),
      ],
    );
    profileSelect.onchange = () => {
      selectedProfile = profileSelect.value;
    };
  }
  if (connInfo.reason) {
    profileHolder.append(E("small", connInfo.reason, "sj-help"));
  }
  if (connInfo.unsupported.length) {
    profileHolder.append(
      E(
        "small",
        `另有 ${connInfo.unsupported.length} 个方案暂不支持独立请求：${connInfo.unsupported
          .map((x) => `${x.name}（${x.reason}）`)
          .join("；")}`,
        "sj-help",
      ),
    );
  }
  profileHolder.append(
    E(
      "small",
      "独立摘要不会切换正文主聊天连接；若所选连接不可用，将直接提示而不会静默改用其他连接。",
      "sj-help",
    ),
  );
  syncProfileVisibility();
  apiSection.append(profileHolder);

  // 直接读取酒馆已有预设（删除“预设类型”下拉）
  const presetListInfo = j.listPresets();
  let selectedMode = s.promptMode === "preset" ? "preset" : "follow";
  let selectedPreset =
    selectedMode === "preset" ? s.preset : presetListInfo.selected;
  let entries = [];
  let selectedIds = new Set();
  let overrides = { ...(s.promptOverrides ?? {}) };
  let entryEdits = { ...(s.entryOverrides ?? {}) };
  let promptInputs = {};
  let localRule = null;

  const presetSelect = ui.select(
    apiSection,
    "酒馆预设",
    selectedMode === "preset" ? s.preset : "",
    [
      [
        "",
        presetListInfo.selected
          ? `跟随当前预设（${presetListInfo.selected}）`
          : "跟随当前预设",
      ],
      ...presetListInfo.names.map((x) => [x, x]),
    ],
  );

  // 整个预设条目区域可收起
  const presetCollapse = disclosure(apiSection, "展开预设条目与插件提示词", false);
  const presetContent = E("div");
  presetCollapse.append(presetContent);

  const loadPresetEntries = (reset = false) => {
    presetContent.replaceChildren();
    selectedMode = presetSelect.value ? "preset" : "follow";
    const c = j.context();
    const pm = c.getPresetManager?.();
    selectedPreset = presetSelect.value || pm?.getSelectedPresetName?.() || "";
    const live = c.chatCompletionSettings;
    const raw =
      !presetSelect.value &&
      c.mainApi === "openai" &&
      Array.isArray(live?.prompts)
        ? live
        : pm?.getCompletionPresetByName?.(selectedPreset);
    entries = presetEntries(raw, c.characterId);

    if (reset) {
      selectedIds = new Set(defaultSelectedPromptIds(entries));
      overrides = {};
      entryEdits = {};
      for (const key of ui.drafts.keys())
        if (key.startsWith(ui.view + ":")) ui.drafts.delete(key);
    } else {
      selectedIds = enabledPresetIds(s, entries);
    }

    localRule = inferRule(entries, j.src.slice(-50));

    presetContent.append(
      E(
        "small",
        entries.length
          ? `已按酒馆原顺序读取 ${entries.length} 条；共用条目开关一次即可复用，摘要/总结专用条目按任务自动互斥，修改只存在插件副本。`
          : "当前预设没有可读取的条目，可在下方直接编辑插件提示词。",
        "sj-help",
      ),
    );

    if (entries.length) {
      const search = ui.field(presetContent, "搜索预设条目", "");
      search.placeholder = "按标题或内容筛选";
      const list = E("div", undefined, "sj-preset-list");
      presetContent.append(list);

      const renderGroups = () => {
        list.replaceChildren();
        const groups = presetGroups(entries, selectedIds);
        for (const group of groups) {
          const gDetails = E("details", undefined, "sj-preset-group");
          gDetails.open = !group.collapsed;

          const summary = E("summary");
          const titleSpan = E(
            "span",
            `${group.name}（${group.items.filter((x) => x.selected).length}/${group.items.length}）`,
          );
          const masterSwitch = makeSwitchButton(
            group.allEnabled,
            `开关分组 ${group.name}`,
            (next) => {
              selectedIds = new Set(
                togglePresetGroup([...selectedIds], entries, group.key, next),
              );
              renderGroups();
              applySearch();
            },
          );
          summary.append(titleSpan, masterSwitch);
          gDetails.append(summary);

          for (const item of group.items) {
            const row = E("div", undefined, "sj-preset-row");
            row.dataset.recordId = selectedPreset + ":" + item.identifier;
            row.dataset.search = (
              (item.name ?? "") +
              " " +
              (item.content ?? "")
            ).toLowerCase();

            const itemDetails = E("details");
            const roleBadge =
              item.taskRole === "floor"
                ? "摘要专用"
                : item.taskRole === "archive"
                  ? "总结专用"
                  : "共用";
            itemDetails.append(
              E(
                "summary",
                `${item.enabled ? "●" : "○"} ${item.name || item.identifier} · ${roleBadge}`,
              ),
              E("pre", entryEdits[item.identifier] ?? item.content ?? ""),
            );
            ui.button(itemDetails, "编辑插件副本", () => {
              if (itemDetails.querySelector("textarea")) return;
              const editInput = ui.field(
                itemDetails,
                `${item.name || item.identifier}（仅插件副本）`,
                entryEdits[item.identifier] ?? item.content ?? "",
                "textarea",
              );
              editInput.oninput = () => {
                entryEdits[item.identifier] = editInput.value;
              };
            });

            const entrySwitch = makeSwitchButton(
              item.selected,
              `启用条目 ${item.name || item.identifier}`,
              (next) => {
                if (next) selectedIds.add(item.identifier);
                else selectedIds.delete(item.identifier);
                renderGroups();
                applySearch();
              },
            );
            row.append(itemDetails, entrySwitch);
            gDetails.append(row);
          }
          list.append(gDetails);
        }
      };

      const applySearch = () => {
        const term = search.value.trim().toLowerCase();
        for (const row of list.querySelectorAll(".sj-preset-row")) {
          row.hidden = !!term && !row.dataset.search.includes(term);
        }
        for (const g of list.children) {
          g.hidden = ![...g.querySelectorAll(".sj-preset-row")].some(
            (r) => !r.hidden,
          );
          if (term) g.open = true;
        }
      };
      search.oninput = applySearch;
      renderGroups();
    }

    const edits = disclosure(presetContent, "插件提示词与提取测试", !!ui.promptSaveStatus);
    const dupFloorPrompts = findDuplicateFloorPrompts(entries, [...selectedIds]);
    if (dupFloorPrompts.length > 1) {
      const dupNotice = E("div", undefined, "sj-sub-panel");
      dupNotice.append(
        E(
          "small",
          `检测到预设中同时启用了 ${dupFloorPrompts.length} 份楼层摘要提示词（${dupFloorPrompts
            .map((x) => x.name || x.identifier)
            .join("、")}），容易导致两版提示词混拼。`,
          "sj-help",
        ),
      );
      ui.button(dupNotice, "清理重复摘要版本（仅保留首条）", () => {
        selectedIds = new Set(
          deduplicateFloorPromptIds([...selectedIds], entries),
        );
        delete overrides.floor;
        loadPresetEntries(false);
        ui.promptSaveStatus = "已清理重复版本，请点击「保存提示词」使其生效。";
        ui.render();
      });
      edits.append(dupNotice);
    }

    const joinKind = (kind) => {
      const ids = new Set(selectedIds);
      return entries
        .filter((x) => {
          if (!ids.has(x.identifier)) return false;
          if (x.taskRole === "shared") return true;
          return kind === "floor"
            ? x.taskRole === "floor"
            : x.taskRole === "archive";
        })
        .map((x) => entryEdits[x.identifier] ?? x.content)
        .join("\n");
    };
    promptInputs = {};
    for (const [kind, label, fallback] of [
      ["floor", "楼层摘要提示词", s.prompt],
      ["month", "月份总结提示词", s.monthPrompt],
      ["year", "年度总结提示词", s.yearPrompt],
    ]) {
      const initial =
        (typeof overrides[kind] === "string" && overrides[kind].trim()
          ? overrides[kind]
          : null) ?? (joinKind(kind) || fallback);
      const input = ui.field(edits, label, initial, "textarea");
      promptInputs[kind] = input;
      input.oninput = () => {
        overrides[kind] = input.value;
      };
      ui.button(edits, "恢复默认" + label, () => {
        const resetVal = joinKind(kind) || fallback;
        input.value = resetVal;
        delete overrides[kind];
      });
    }

    const promptSaveRow = E("div", undefined, "sj-inline-row");
    const savePromptBtn = ui.button(promptSaveRow, "保存提示词", async () => {
      const floorText = String(promptInputs.floor?.value ?? "").trim();
      const monthText = String(promptInputs.month?.value ?? "").trim();
      const yearText = String(promptInputs.year?.value ?? "").trim();
      if (!floorText) throw Error("楼层摘要提示词不能为空");
      const res = await j.savePrompts({
        floor: floorText,
        month: monthText,
        year: yearText,
        entryOverrides: entryEdits,
        selectedPromptIds: [...selectedIds],
      });
      overrides.floor = floorText;
      if (monthText) overrides.month = monthText;
      if (yearText) overrides.year = yearText;
      ui.promptSaveStatus = res.verified
        ? `✓ 提示词已保存并完成读回核验（版本 v${res.revision}，楼层摘要提示词 ${res.activeFloorPrompt.length} 字已生效）`
        : "提示词已写入，但未能完成服务端读回核验，请查看诊断信息。";
    });
    savePromptBtn.className = "sj-btn-accent";
    edits.append(promptSaveRow);
    if (ui.promptSaveStatus) {
      edits.append(E("small", ui.promptSaveStatus, "sj-save-ok"));
    }

    const ruleStatus = E(
      "p",
      localRule
        ? `已从预设自动识别摘要格式：${localRule.tag ? `<${localRule.tag}>` : "折叠摘要"}`
        : "未能唯一识别正文摘要格式，不会盲目猜测；如需正文提取可展开手动校正。",
      "sj-help",
    );
    edits.append(ruleStatus);
    const sample = ui.field(
      edits,
      "预览原始楼层编号",
      j.src.at(-1)?.index ?? 0,
      "number",
    );
    ui.button(edits, "测试自动提取", () => {
      const source = j.src.find((x) => x.index === Number(sample.value));
      if (!source) throw Error("该楼层不存在");
      if (!localRule) throw Error("当前格式未唯一识别，请先校正");
      ruleStatus.textContent = "提取预览：" + M.extract(source.raw, localRule);
    });

    const correction = disclosure(edits, "手动校正提取规则（仅识别失败时需要）");
    const oldRule = localRule ?? j.rule();
    const rType = ui.select(correction, "格式类型", oldRule.type, [
      ["tag", "标签"],
      ["markers", "起止标记"],
      ["regex", "正则"],
    ]);
    const rTag = ui.field(correction, "标签名称", oldRule.tag ?? "");
    const rStart = ui.field(correction, "起始标记", oldRule.start ?? "");
    const rEnd = ui.field(correction, "结束标记", oldRule.end ?? "");
    const rPattern = ui.field(correction, "正则表达式", oldRule.pattern ?? "");
    const rGroup = ui.field(correction, "捕获组序号", oldRule.group ?? 1, "number");
    ui.button(correction, "采用校正规则", () => {
      if (rType.value === "regex") new RegExp(rPattern.value);
      localRule = {
        type: rType.value,
        tag: rTag.value.trim(),
        start: rStart.value,
        end: rEnd.value,
        pattern: rPattern.value,
        group: Number(rGroup.value) || 1,
        multiple: "review",
        version: 1,
        manual: true,
      };
      ruleStatus.textContent = "已暂存校正规则，点击「保存 API 与预设」后生效。";
    });
  };

  presetSelect.onchange = () => loadPresetEntries(true);
  loadPresetEntries(false);

  ui.button(apiSection, "保存 API 与预设", async () => {
    await j.change(() => {
      if (apiMode === "profile" && !selectedProfile)
        throw Error("已选择使用独立 API，请先选择一个可用的连接配置");
      s.apiMode = apiMode;
      s.profile = apiMode === "profile" ? selectedProfile : "";
      s.preset = selectedPreset ?? "";
      s.promptMode = entries.length ? selectedMode : "custom";
      s.selectedPromptIds = [...selectedIds];
      // Sync legacy arrays for compatibility with any downstream consumers
      s.promptIds = entries
        .filter(
          (x) =>
            selectedIds.has(x.identifier) &&
            (x.taskRole === "floor" || x.taskRole === "shared"),
        )
        .map((x) => x.identifier);
      s.archivePromptIds = entries
        .filter(
          (x) =>
            selectedIds.has(x.identifier) &&
            (x.taskRole === "archive" || x.taskRole === "shared"),
        )
        .map((x) => x.identifier);
      // Always capture live textarea values so edited prompts never revert to hardcoded defaults.
      const nextOverrides = { ...overrides };
      for (const [kind, settingKey] of [
        ["floor", "prompt"],
        ["month", "monthPrompt"],
        ["year", "yearPrompt"],
      ]) {
        const liveVal = promptInputs[kind]?.value;
        if (typeof liveVal === "string" && liveVal.trim()) {
          nextOverrides[kind] = liveVal.trim();
          s[settingKey] = liveVal.trim();
        }
      }
      s.promptOverrides = nextOverrides;
      s.entryOverrides = entryEdits;
      const presetKey = (j.context().mainApi ?? "current") + ":" + selectedPreset;
      if (selectedMode === "follow") {
        s.activePromptPresetKey = presetKey;
      }
      s.promptBindings ??= {};
      s.promptBindings[presetKey] = {
        promptIds: s.promptIds,
        archivePromptIds: s.archivePromptIds,
        selectedPromptIds: s.selectedPromptIds,
        promptOverrides: M.clone(s.promptOverrides),
        entryOverrides: M.clone(s.entryOverrides ?? {}),
      };
      if (localRule) {
        s.rules[presetKey] = {
          ...localRule,
          version: (s.rules[presetKey]?.version ?? 0) + 1,
        };
      }
    }, "保存 API 与预设");
    ui.promptSaveStatus = j.saved
      ? `✓ API 与预设及提示词已保存并完成读回核验（版本 v${j.lastSave?.revision ?? j.db.revision}）`
      : "设置已写入，请查看诊断区确认保存核验状态。";
  });
  p.append(apiSection);

  // =========================================================================
  // 2. 提醒设置（三项开关，开关与说明同行 + 下方小字）
  // =========================================================================
  const remindSection = E("section");
  remindSection.append(E("h2", "提醒设置"));
  const remDates = switchRow(
    ui,
    remindSection,
    "临近节日或重要日期时提醒",
    s.reminderDates !== false,
    "依据当前剧情日期提前提醒，不会自动修改剧情或调用模型。",
  );
  const remContext = switchRow(
    ui,
    remindSection,
    "上下文偏长时提醒整理成总结",
    s.reminderContext !== false,
    "当历史记忆接近当前连接可用容量时，提示前往整理阶段总结。",
  );
  const remManual = switchRow(
    ui,
    remindSection,
    "未开启自动摘要时提醒手动整理",
    s.reminderManual !== false,
    "待整理楼层累积到一定数量后提示，避免重复弹窗。",
  );
  ui.button(remindSection, "保存提醒设置", () =>
    j.change(() => {
      s.reminderDates = remDates.checked;
      s.reminderContext = remContext.checked;
      s.reminderManual = remManual.checked;
    }, "提醒设置"),
  );
  p.append(remindSection);

  // =========================================================================
  // 3. 保存方式与插入深度（独立/世界书/作者注释 + 作者注释式单选与同行深度 + 合并世界书备份恢复）
  // =========================================================================
  const deliverySection = E("section");
  deliverySection.append(E("h2", "保存方式与插入深度"));

  const modeSelect = ui.select(
    deliverySection,
    "保存和插入方式",
    s.deliveryMode ?? "independent",
    [
      ["independent", "插件独立保存（推荐）"],
      ["world", "User 世界书（酒馆原生插入）"],
      ["note", "作者注释（酒馆原生插入）"],
    ],
  );
  const modeHelp = E("small", "", "sj-help");
  deliverySection.append(modeHelp);

  // 独立保存：作者注释式排法（插入位置单选 + 深度与角色同一行）
  const independentBox = E("div", undefined, "sj-sub-panel");
  let chosenPosition = Number(s.position ?? 1);
  const posGroup = E("div", undefined, "sj-radio-group");
  posGroup.append(E("small", "插入位置"));
  for (const [val, label] of [
    ["1", "聊天的特定深度（Chat History）"],
    ["0", "故事字符串之后（After Story String）"],
    ["2", "故事字符串之前（Before Story String）"],
  ]) {
    radioOption(
      posGroup,
      "sj-indep-pos",
      val,
      label,
      String(chosenPosition) === val,
      (v) => {
        chosenPosition = Number(v);
        syncDepthRow();
      },
    );
  }
  independentBox.append(posGroup);

  const depthRow = E("div", undefined, "sj-depth-row");
  const depthInput = ui.field(depthRow, "深度", s.depth ?? 1, "number");
  depthInput.min = "0";
  const roleSelect = ui.select(depthRow, "角色", String(s.role ?? 0), [
    ["0", "System"],
    ["1", "User"],
    ["2", "Assistant"],
  ]);
  independentBox.append(depthRow);
  const syncDepthRow = () => {
    depthRow.hidden = chosenPosition !== 1;
  };
  syncDepthRow();
  deliverySection.append(independentBox);

  // 世界书保存：合并目标选择、保存、备份与恢复入口（删除导入导出区的重复配置）
  const worldBox = E("div", undefined, "sj-sub-panel");
  const worldInput = ui.field(worldBox, "目标 User 世界书名称", s.worldName ?? "");
  worldInput.placeholder = "输入已存在的酒馆世界书名称";
  const worldActions = E("div", undefined, "sj-inline-row");
  ui.button(worldActions, "备份有效手账到该世界书", async () => {
    const name = worldInput.value.trim();
    if (!name) throw Error("请先填写目标 User 世界书名称");
    const msg = await mirrorWorld(j, name);
    worldStatus.textContent = msg;
  });
  ui.button(worldActions, "从该世界书读取备份恢复", async () => {
    const name = worldInput.value.trim();
    if (!name) throw Error("请先填写目标 User 世界书名称");
    const backups = await worldBackup(j, name);
    worldRestoreArea.replaceChildren();
    if (!backups.length) {
      worldRestoreArea.append(
        E("small", "该世界书中未找到往事手账专属备份条目。", "sj-help"),
      );
      return;
    }
    for (const item of backups) {
      const card = E("article", undefined, "sj-entry");
      card.append(
        E(
          "p",
          `${item.name || "手账备份"} · ${item.pack.records.length} 条记录`,
        ),
      );
      ui.button(card, "追加恢复到当前手账", () =>
        j.change((db) => M.importBook(db, item.pack), "从世界书恢复历史"),
      );
      worldRestoreArea.append(card);
    }
  });
  const worldStatus = E("small", "", "sj-help");
  const worldRestoreArea = E("div");
  worldBox.append(worldActions, worldStatus, worldRestoreArea);
  deliverySection.append(worldBox);

  const syncModeUI = () => {
    independentBox.hidden = modeSelect.value !== "independent";
    worldBox.hidden = modeSelect.value !== "world";
    modeHelp.textContent =
      modeSelect.value === "independent"
        ? "完整手账随当前聊天存档保存在酒馆服务器（不依赖浏览器缓存），由插件根据连接上下文自动控制记忆长度，并按下方深度插入。"
        : modeSelect.value === "world"
          ? "只管理本手账的专属条目，不改动世界书其他条目；深度和角色沿用酒馆世界书设置，完整来源档案仍保留在聊天存档中。"
          : "只更新作者注释中的专属区域，保留你原有的注释文字；深度、角色和插入频率沿用酒馆作者注释。注意：该区域仅保存记忆文本，不能单独作为完整手账备份。";
  };
  modeSelect.onchange = syncModeUI;
  syncModeUI();

  ui.button(deliverySection, "保存并应用保存方式", () =>
    j.change(() => {
      if (modeSelect.value === "world" && !worldInput.value.trim())
        throw Error("请填写目标 User 世界书名称");
      const d = Number(depthInput.value);
      if (!Number.isSafeInteger(d) || d < 0) throw Error("插入深度须为非负整数");
      s.deliveryMode = modeSelect.value;
      s.worldName = worldInput.value.trim();
      s.inject = true;
      s.injectMode = "slot";
      s.position = chosenPosition;
      s.depth = d;
      s.role = Number(roleSelect.value);
    }, "保存方式与插入深度"),
  );
  p.append(deliverySection);

  // =========================================================================
  // 4. 低频功能整体收起（文件备份导入导出 / 提取与日期排查 / 诊断与日志）
  // =========================================================================
  const transferBox = disclosure(p, "备份、导入与恢复（JSON 文件）");
  ui.transfer(transferBox);

  const troubleshoot = disclosure(p, "提取与日期排查（低频）");
  troubleshoot.append(
    E(
      "small",
      "正常情况下日期与记忆长度由插件自动处理；仅当特定预设格式无法识别或需调整辅助标签时使用。",
      "sj-help",
    ),
  );
  const windowField = ui.field(
    troubleshoot,
    "模型保留最近完整正文层数（滑动窗口 N）",
    s.window ?? 5,
    "number",
  );
  windowField.min = "0";
  const thresholdField = ui.field(
    troubleshoot,
    "大总结提醒阈值（已归档单层摘要数 M）",
    s.consolidateThreshold ?? 20,
    "number",
  );
  thresholdField.min = "1";
  const batchField = ui.field(
    troubleshoot,
    "长篇分批大小（每批切分层数，默认 10）",
    s.batch ?? 10,
    "number",
  );
  batchField.min = "1";
  batchField.max = "50";
  const timeAnchor = ui.field(
    troubleshoot,
    "剧情初始日期锚点（可选，YYYY / YYYY-MM / YYYY-MM-DD）",
    s.timeAnchor ?? "",
  );
  const timeTag = ui.field(troubleshoot, "状态栏日期标签（可选）", s.timeTag ?? "");
  const timePattern = ui.field(
    troubleshoot,
    "状态栏日期正则（可选）",
    s.timePattern ?? "",
  );
  const keepTag = ui.field(
    troubleshoot,
    "正文保留标签（留空读取全文）",
    s.keepTag ?? "",
  );
  const excludeTags = ui.field(
    troubleshoot,
    "排除辅助标签（逗号分隔）",
    s.excludeTags ?? "think,thinking,options,ooc",
  );
  const tsRow = E("div", undefined, "sj-inline-row");
  ui.button(tsRow, "保存排查规则", () =>
    j.change(() => {
      const w = Number(windowField.value);
      const m = Number(thresholdField.value);
      const b = Number(batchField.value);
      if (!Number.isSafeInteger(w) || w < 0)
        throw Error("保留完整正文层数须为非负整数");
      if (!Number.isSafeInteger(m) || m < 1)
        throw Error("大总结阈值 M 须为正整数");
      if (!Number.isSafeInteger(b) || b < 1 || b > 50)
        throw Error("分批大小须为 1–50 的整数");
      if (timeAnchor.value.trim() && !M.dateInfo(timeAnchor.value.trim()).value)
        throw Error("日期锚点格式无效");
      if (timePattern.value.trim()) new RegExp(timePattern.value.trim());
      s.window = w;
      s.consolidateThreshold = m;
      s.batch = b;
      s.timeAnchor = timeAnchor.value.trim();
      s.timeTag = timeTag.value.trim();
      s.timePattern = timePattern.value.trim();
      s.keepTag = keepTag.value.trim();
      s.excludeTags = excludeTags.value.trim();
    }, "排查规则设置"),
  );
  ui.button(tsRow, "选择排除楼层", () => ui.selectSources(troubleshoot));
  troubleshoot.append(tsRow);

  const diagBox = disclosure(p, "诊断与运行日志");
  ui.diagnostics(diagBox);
}
