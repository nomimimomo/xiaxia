import * as M from "./model.js";
import {
  presetEntries,
  loadPresetByName,
  defaultSelectedPromptIds,
  enabledPresetIds,
  presetGroups,
  togglePresetGroup,
  findDuplicateFloorPrompts,
  deduplicateFloorPromptIds,
  detectMixedSummaryBlocks,
  extractPrimarySummarySegment,
  scanPresetTags,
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

function clearSettingsDrafts(ui) {
  for (const key of [...ui.drafts.keys()]) {
    if (key.startsWith("settings:")) ui.drafts.delete(key);
  }
}

export function configuration(ui, p) {
  const j = ui.j,
    s = j.db.settings;

  // =========================================================================
  // 0. 插件总开关（启用 / 不启用插件）
  // =========================================================================
  const powerSection = E("section");
  powerSection.append(E("h2", "插件运行状态"));
  const disableSwitch = switchRow(
    ui,
    powerSection,
    "启用往事手账（勾选/开启即启用）",
    j.isPluginEnabled?.(),
    "关闭后暂停摘要、总结与上下文注入；重新开启后恢复原摘要方式。",
  );
  disableSwitch.onchange = () => {
    ui.run(() => j.setPluginEnabled(disableSwitch.checked));
  };
  p.append(powerSection);

  // =========================================================================
  // 1. API 与预设（修复预设选择持久化 + 多段提示词混版检测与真实落盘）
  // =========================================================================
  const apiSection = E("section");
  apiSection.append(E("h2", "API 与预设"));

  let apiMode = s.apiMode ?? (s.profile ? "profile" : "follow");
  const connInfo = j.listConnections();
  let selectedProfile = s.profile ?? "";

  const apiModeGroup = E("div", undefined, "sj-radio-group");
  apiModeGroup.append(E("small", "摘要与总结使用的连接"));
  const profileHolder = E("div", undefined, "sj-sub-panel");

  let saveApiBtn = null;
  let followRadio = null;
  const syncProfileVisibility = () => {
    profileHolder.hidden = apiMode !== "profile";
    if (saveApiBtn) {
      saveApiBtn.disabled = apiMode === "profile" && !selectedProfile;
    }
  };

  followRadio = radioOption(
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
      syncProfileVisibility();
    };
  } else {
    const guideCard = E("div", undefined, "sj-guide-card");
    guideCard.append(
      E("strong", "当前没有可用的独立连接配置"),
      E(
        "p",
        connInfo.reason ||
          "请先在酒馆「连接管理器（Connection Manager）」中创建并启用至少一个 API 连接方案；或点击下方按钮显式切回跟随当前酒馆 API（不会静默自动切换）。",
        "sj-help",
      ),
    );
    const guideRow = E("div", undefined, "sj-inline-row");
    const backBtn = ui.button(guideRow, "切回跟随当前酒馆 API", () => {
      apiMode = "follow";
      selectedProfile = "";
      if (followRadio) followRadio.checked = true;
      syncProfileVisibility();
    });
    backBtn.className = "sj-btn-accent";
    guideCard.append(guideRow);
    profileHolder.append(guideCard);
  }
  if (connInfo.reason && connInfo.profiles.length) {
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

  // 直接读取酒馆已有预设，并确保已保存的固定预设永远不会在重开时回退为“跟随当前预设”
  const presetListInfo = j.listPresets();
  const savedFixedPreset = s.promptMode === "preset" && s.preset ? s.preset : "";
  let selectedMode = savedFixedPreset ? "preset" : "follow";
  let selectedPreset = savedFixedPreset || presetListInfo.selected;
  let entries = [];
  let selectedIds = new Set();
  let overrides = { ...(s.promptOverrides ?? {}) };
  let entryEdits = { ...(s.entryOverrides ?? {}) };
  let promptInputs = {};
  let touchedPrompts = new Set();
  let localRule = null;

  const presetNames = [...presetListInfo.names];
  if (savedFixedPreset && !presetNames.includes(savedFixedPreset)) {
    presetNames.unshift(savedFixedPreset);
  }

  const presetSelect = ui.select(
    apiSection,
    "酒馆预设",
    savedFixedPreset,
    [
      [
        "",
        presetListInfo.selected
          ? `跟随当前预设（${presetListInfo.selected}）`
          : "跟随当前预设",
      ],
      ...presetNames.map((x) => [x, x]),
    ],
  );
  // Keep saved fixed preset selected even if stale draft existed
  if (savedFixedPreset && !ui.drafts.has("settings::酒馆预设")) {
    presetSelect.value = savedFixedPreset;
  }

  // 整个预设条目区域可收起
  const presetCollapse = disclosure(
    apiSection,
    "展开预设条目与插件提示词",
    !!ui.promptSaveStatus,
  );
  const presetContent = E("div");
  presetCollapse.append(presetContent);

  const loadPresetEntries = (reset = false) => {
    presetContent.replaceChildren();
    const chosenName = String(presetSelect.value ?? "").trim();
    selectedMode = chosenName ? "preset" : "follow";
    const c = j.context();
    const pm = c.getPresetManager?.();
    selectedPreset = chosenName || pm?.getSelectedPresetName?.() || "";
    const raw = loadPresetByName(c, chosenName);
    entries = presetEntries(raw, c.characterId);

    const presetKey = (c.mainApi ?? "current") + ":" + selectedPreset;
    const savedBinding = s.promptBindings?.[presetKey];

    if (reset) {
      if (savedBinding) {
        selectedIds = new Set(
          savedBinding.selectedPromptIds ?? defaultSelectedPromptIds(entries),
        );
        overrides = M.clone(savedBinding.promptOverrides ?? {});
        entryEdits = M.clone(savedBinding.entryOverrides ?? {});
      } else {
        selectedIds = new Set(defaultSelectedPromptIds(entries));
        overrides = {};
        entryEdits = {};
      }
      clearSettingsDrafts(ui);
      // Restore current select draft after clearing
      ui.drafts.set("settings::酒馆预设", chosenName);
    } else {
      selectedIds = enabledPresetIds(s, entries);
    }

    localRule = inferRule(entries, j.src.slice(-50));

    presetContent.append(
      E(
        "small",
        entries.length
          ? `已按酒馆原顺序读取 ${entries.length} 条${chosenName ? `（固定预设：${chosenName}）` : ""}；共用条目开关一次即可复用，摘要/总结专用条目按任务自动互斥，修改只存在插件副本。`
          : chosenName
            ? `已选定预设「${chosenName}」（当前未读取到内置条目列表，将持久化该预设名并在下方直接使用保存的插件提示词）。`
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

    const edits = disclosure(presetContent, "插件提示词与提取测试", true);

    const joinKind = (kind, idsSet = selectedIds) => {
      const ids = new Set(idsSet);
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

    const currentFloorPreview =
      (typeof overrides.floor === "string" && overrides.floor.trim()
        ? overrides.floor
        : null) ?? (joinKind("floor") || s.prompt);
    const dupFloorPrompts = findDuplicateFloorPrompts(entries, [...selectedIds]);
    const mixedBlockInfo = detectMixedSummaryBlocks(currentFloorPreview);

    if (dupFloorPrompts.length > 1 || mixedBlockInfo.isMixed) {
      const dupNotice = E("div", undefined, "sj-sub-panel");
      const reasons = [];
      if (dupFloorPrompts.length > 1) {
        reasons.push(
          `同时启用了 ${dupFloorPrompts.length} 份摘要条目（${dupFloorPrompts
            .map((x) => x.name || x.identifier)
            .join("、")}）`,
        );
      }
      if (mixedBlockInfo.isMixed) {
        reasons.push(
          `检测到多段 {{setvar::summary::...}} / <片段summary> 混版（共 ${mixedBlockInfo.count} 段）`,
        );
      }
      dupNotice.append(
        E(
          "small",
          `提示词混版提醒：${reasons.join("；")}。点击下方按钮将立即清理混版、仅保留首条并真实落盘保存。`,
          "sj-help",
        ),
      );
      const keepFirstBtn = ui.button(
        dupNotice,
        "清理重复摘要版本（仅保存首条）",
        async () => {
          const dedupedIds = deduplicateFloorPromptIds([...selectedIds], entries);
          // Also strip mixed summary segments inside any selected floor entry overrides
          for (const e of entries) {
            if (!dedupedIds.includes(e.identifier)) continue;
            const rawContent = entryEdits[e.identifier] ?? e.content ?? "";
            if (detectMixedSummaryBlocks(rawContent).isMixed) {
              entryEdits[e.identifier] = extractPrimarySummarySegment(rawContent);
            }
          }
          const liveEdited = String(promptInputs.floor?.value ?? "").trim();
          const candidateFloor =
            liveEdited && liveEdited !== currentFloorPreview
              ? extractPrimarySummarySegment(liveEdited)
              : extractPrimarySummarySegment(
                  joinKind("floor", dedupedIds) || liveEdited || s.prompt,
                );
          const manualVal =
            touchedPrompts.has("manual") || overrides.manual
              ? String(promptInputs.manual?.value ?? "").trim()
              : undefined;
          const monthVal =
            touchedPrompts.has("month") || overrides.month
              ? String(promptInputs.month?.value ?? "").trim()
              : undefined;
          const yearVal =
            touchedPrompts.has("year") || overrides.year
              ? String(promptInputs.year?.value ?? "").trim()
              : undefined;
          const res = await j.savePrompts({
            floor: candidateFloor,
            manual: manualVal,
            month: monthVal || undefined,
            year: yearVal || undefined,
            entryOverrides: entryEdits,
            selectedPromptIds: dedupedIds,
            promptMode: selectedMode,
            preset: selectedMode === "preset" ? selectedPreset : "",
          });
          selectedIds = new Set(dedupedIds);
          overrides.floor = candidateFloor;
          if (promptInputs.floor) promptInputs.floor.value = candidateFloor;
          clearSettingsDrafts(ui);
          ui.promptSaveStatus = res.verified
            ? `✓ 已清理混版并仅保存首条，完成读回核验（版本 v${res.revision}，生效提示词 ${res.activeFloorPrompt.length} 字${res.promptMode === "preset" && res.preset ? ` · 固定预设：${res.preset}` : ""}）`
            : "已写入首条提示词，但未能完成服务端读回核验，请查看诊断信息。";
        },
      );
      keepFirstBtn.className = "sj-btn-accent";
      edits.append(dupNotice);
    }

    promptInputs = {};
    touchedPrompts = new Set();
    for (const [kind, label, fallback] of [
      ["floor", "楼层摘要提示词（自动滑动窗口摘要使用）", s.prompt],
      [
        "manual",
        "手动总结提示词（手动选范围/逐回合总结使用；留空则沿用楼层摘要或预设总结条目）",
        "",
      ],
      ["month", "月度总结提示词（阶段大总结使用）", s.monthPrompt],
      ["year", "年度总结提示词（阶段大总结使用）", s.yearPrompt],
    ]) {
      const initial =
        (typeof overrides[kind] === "string" && overrides[kind].trim()
          ? overrides[kind]
          : null) ?? (kind === "manual" ? "" : joinKind(kind) || fallback);
      const input = ui.field(edits, label, initial, "textarea");
      promptInputs[kind] = input;
      input.oninput = () => {
        touchedPrompts.add(kind);
        if (input.value.trim()) overrides[kind] = input.value;
        else delete overrides[kind];
      };
      ui.button(edits, "恢复默认" + label.split("（")[0], () => {
        const resetVal = kind === "manual" ? "" : joinKind(kind) || fallback;
        input.value = resetVal;
        touchedPrompts.add(kind);
        delete overrides[kind];
      });
    }

    const promptSaveRow = E("div", undefined, "sj-inline-row");
    const savePromptBtn = ui.button(promptSaveRow, "保存提示词", async () => {
      const floorText = String(promptInputs.floor?.value ?? "").trim();
      if (!floorText) throw Error("楼层摘要提示词不能为空");
      const manualText =
        touchedPrompts.has("manual") || overrides.manual
          ? String(promptInputs.manual?.value ?? "").trim()
          : undefined;
      const monthText =
        touchedPrompts.has("month") || overrides.month
          ? String(promptInputs.month?.value ?? "").trim()
          : undefined;
      const yearText =
        touchedPrompts.has("year") || overrides.year
          ? String(promptInputs.year?.value ?? "").trim()
          : undefined;
      const res = await j.savePrompts({
        floor: floorText,
        manual: manualText,
        month: monthText,
        year: yearText,
        entryOverrides: entryEdits,
        selectedPromptIds: [...selectedIds],
        promptMode: selectedMode,
        preset: selectedMode === "preset" ? selectedPreset : "",
      });
      overrides.floor = floorText;
      if (manualText !== undefined) {
        if (manualText) overrides.manual = manualText;
        else delete overrides.manual;
      }
      if (monthText !== undefined) {
        if (monthText) overrides.month = monthText;
        else delete overrides.month;
      }
      if (yearText !== undefined) {
        if (yearText) overrides.year = yearText;
        else delete overrides.year;
      }
      clearSettingsDrafts(ui);
      ui.promptSaveStatus = res.verified
        ? `✓ 提示词已保存并完成读回核验（版本 v${res.revision}，楼层摘要提示词 ${res.activeFloorPrompt.length} 字已生效${res.promptMode === "preset" && res.preset ? ` · 固定预设：${res.preset}` : ""}）`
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

  saveApiBtn = ui.button(apiSection, "保存 API 与预设", async () => {
    await j.change(() => {
      if (apiMode === "profile" && !selectedProfile)
        throw Error("已选择使用独立 API，请先选择一个可用的连接配置");
      const chosenPresetName = String(presetSelect.value ?? "").trim();
      const nextMode = chosenPresetName ? "preset" : "follow";
      const activePresetName =
        nextMode === "preset"
          ? chosenPresetName
          : j.context().getPresetManager?.()?.getSelectedPresetName?.() ?? "";
      s.apiMode = apiMode;
      s.profile = apiMode === "profile" ? selectedProfile : "";
      s.preset = nextMode === "preset" ? chosenPresetName : "";
      // Preserve explicit preset selection even if preset entries list was temporarily empty!
      s.promptMode = nextMode;
      s.selectedPromptIds = [...selectedIds];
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
      const nextOverrides = { ...overrides };
      const floorLive = promptInputs.floor?.value;
      if (typeof floorLive === "string" && floorLive.trim()) {
        nextOverrides.floor = floorLive.trim();
        s.prompt = floorLive.trim();
      }
      if (touchedPrompts.has("manual") || overrides.manual) {
        const manualLive = String(promptInputs.manual?.value ?? "").trim();
        if (manualLive) nextOverrides.manual = manualLive;
        else delete nextOverrides.manual;
      }
      for (const [kind, settingKey] of [
        ["month", "monthPrompt"],
        ["year", "yearPrompt"],
      ]) {
        if (!touchedPrompts.has(kind) && !overrides[kind]) continue;
        const liveVal = String(promptInputs[kind]?.value ?? "").trim();
        if (liveVal) {
          nextOverrides[kind] = liveVal;
          s[settingKey] = liveVal;
        } else {
          delete nextOverrides[kind];
        }
      }
      s.promptOverrides = nextOverrides;
      s.entryOverrides = entryEdits;
      const presetKey = (j.context().mainApi ?? "current") + ":" + activePresetName;
      s.activePromptPresetKey = presetKey;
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
    clearSettingsDrafts(ui);
    ui.promptSaveStatus = j.saved
      ? `✓ API 与预设及提示词已保存并完成读回核验（版本 v${j.lastSave?.revision ?? j.db.revision}${s.promptMode === "preset" && s.preset ? ` · 固定预设：${s.preset}` : " · 跟随当前预设"}）`
      : "设置已写入，请查看诊断区确认保存核验状态。";
  });
  saveApiBtn.className = "sj-btn-accent";
  syncProfileVisibility();
  p.append(apiSection);

  // =========================================================================
  // 2. 正文清洗与标签白名单发送控制（大幅节省无关标签 Token，如 <btztl>/<drama>/<mutter>）
  // =========================================================================
  const cleanSection = E("section");
  cleanSection.append(
    E("h2", "正文清洗与标签白名单发送控制"),
    E(
      "small",
      "控制发送给摘要/总结模型的正文范围：可选白名单模式（仅发送选定标签内正文，避免把状态栏 <btztl> 等无关标签发给模型），并自动剔除 <drama>、<mutter>、<Request:...>、<back_to_index2> 等干扰内容；时间/地点/人物仍会从本地原文与状态栏准确读取，不遗漏也不编造。",
      "sj-help",
    ),
  );

  const filterModeSelect = ui.select(
    cleanSection,
    "发送过滤方式",
    s.tagFilterMode ?? "blacklist",
    [
      ["blacklist", "发送全文并剔除干扰标签（默认）"],
      ["whitelist", "标签白名单模式（仅发送选定标签内的正文）"],
    ],
  );
  const whitelistInput = ui.field(
    cleanSection,
    "白名单标签（逗号分隔，仅发送这些标签内内容，如 content,story）",
    s.whitelistTags ?? "",
  );
  const whitelistFallbackSelect = ui.select(
    cleanSection,
    "楼层不含白名单标签时的处理",
    s.whitelistFallback ?? "cleaned",
    [
      ["cleaned", "自动回退为清洗后全文（避免漏掉普通对话/开场白）"],
      ["strict", "严格跳过未命中白名单的楼层"],
    ],
  );
  const excludeTagsInput = ui.field(
    cleanSection,
    "剔除干扰标签（逗号分隔，自动额外清除 <Request:...> 与 <back_to_index2>）",
    s.excludeTags ?? M.defaults.excludeTags,
  );

  const toggleTagInTarget = (tag) => {
    const inp =
      filterModeSelect.value === "whitelist" ? whitelistInput : excludeTagsInput;
    const cur = inp.value
      .split(/[,，]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    const next = cur.includes(tag)
      ? cur.filter((x) => x !== tag)
      : [...cur, tag];
    inp.value = next.join(",");
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const scannedTags = M.scanChatTags(j.src);
  if (scannedTags.length) {
    const chipWrap = E("div", undefined, "sj-tag-chips");
    chipWrap.append(
      E(
        "small",
        "在当前存档中检测到的标签（点击快速加入/移出白名单或剔除列表）：",
        "sj-help",
      ),
    );
    const chipRow = E("div", undefined, "sj-inline-row");
    for (const item of scannedTags.slice(0, 16)) {
      const chipBtn = ui.button(chipRow, `<${item.tag}> (${item.count})`, () =>
        toggleTagInTarget(item.tag),
      );
      chipBtn.className = item.isNoise ? "sj-tag-chip sj-tag-noise" : "sj-tag-chip";
    }
    chipWrap.append(chipRow);
    cleanSection.append(chipWrap);
  }

  const presetScanBox = E("div", undefined, "sj-tag-chips");
  const renderPresetTagChips = () => {
    presetScanBox.replaceChildren();
    const detected = scanPresetTags(entries);
    if (!detected.length) {
      presetScanBox.append(
        E("small", "当前预设中未扫描到明显的正文/摘要标签候选。", "sj-help"),
      );
      return;
    }
    presetScanBox.append(
      E(
        "small",
        "从当前预设扫描到的标签候选（点击快速加入/移出当前列表）：",
        "sj-help",
      ),
    );
    const row = E("div", undefined, "sj-inline-row");
    for (const item of detected.slice(0, 16)) {
      const kindBadge =
        item.kind === "summary"
          ? " · 摘要"
          : item.kind === "content"
            ? " · 正文"
            : "";
      const btn = ui.button(row, `<${item.tag}>${kindBadge}`, () =>
        toggleTagInTarget(item.tag),
      );
      btn.className = "sj-tag-chip";
    }
    presetScanBox.append(row);
  };
  cleanSection.append(presetScanBox);

  const syncCleanVisibility = () => {
    const isWL = filterModeSelect.value === "whitelist";
    whitelistInput.parentElement.hidden = !isWL;
    whitelistFallbackSelect.parentElement.hidden = !isWL;
  };
  filterModeSelect.onchange = syncCleanVisibility;
  syncCleanVisibility();

  const cleanPreviewOut = E("pre", "", "sj-clean-preview");
  cleanPreviewOut.hidden = true;
  const cleanActions = E("div", undefined, "sj-inline-row");
  const saveCleanBtn = ui.button(cleanActions, "保存正文清洗配置", async () => {
    await j.change(() => {
      s.tagFilterMode = filterModeSelect.value;
      s.whitelistTags = whitelistInput.value.trim();
      s.whitelistFallback = whitelistFallbackSelect.value;
      s.excludeTags = excludeTagsInput.value.trim();
    }, "正文清洗与标签白名单配置");
    clearSettingsDrafts(ui);
    ui.cleanSaveStatus = j.saved
      ? `✓ 正文清洗配置已保存并核验（模式：${s.tagFilterMode === "whitelist" ? `白名单 [${s.whitelistTags || "未填"}]` : "黑名单剔除"}）`
      : "清洗配置已写入，请查看诊断区。";
  });
  saveCleanBtn.className = "sj-btn-accent";
  ui.button(cleanActions, "从当前预设扫描标签", () => renderPresetTagChips());
  ui.button(cleanActions, "预览最新楼层清洗效果", () => {
    const sample = [...j.src].reverse().find((x) => !x.isTrueSystem);
    if (!sample) throw Error("当前没有可预览的楼层");
    const previewText = M.clean(sample.raw, {
      ...s,
      tagFilterMode: filterModeSelect.value,
      whitelistTags: whitelistInput.value.trim(),
      whitelistFallback: whitelistFallbackSelect.value,
      excludeTags: excludeTagsInput.value.trim(),
    });
    cleanPreviewOut.hidden = false;
    cleanPreviewOut.textContent = `【第 ${sample.index} 楼发送正文预览（${previewText.length} 字）】\n${previewText || "（清洗后为空）"}`;
  });

  // Scheme export/import (inspired by preset tag scheme backup/restore)
  const schemeFile = E("input");
  schemeFile.type = "file";
  schemeFile.accept = ".json";
  schemeFile.hidden = true;
  schemeFile.onchange = () => {
    ui.run(async () => {
      const f = schemeFile.files?.[0];
      if (!f) return;
      if (f.size > 2_000_000) throw Error("方案文件超过 2MB");
      const data = JSON.parse(await f.text());
      const cfg = data?.cleaning ?? data;
      if (!cfg || typeof cfg !== "object") throw Error("不是有效的清洗与标签方案文件");
      await j.change(() => {
        if (cfg.tagFilterMode === "whitelist" || cfg.tagFilterMode === "blacklist")
          s.tagFilterMode = cfg.tagFilterMode;
        if (typeof cfg.whitelistTags === "string")
          s.whitelistTags = cfg.whitelistTags.trim();
        if (cfg.whitelistFallback === "cleaned" || cfg.whitelistFallback === "strict")
          s.whitelistFallback = cfg.whitelistFallback;
        if (typeof cfg.excludeTags === "string")
          s.excludeTags = cfg.excludeTags.trim();
        if (typeof cfg.timeTag === "string") s.timeTag = cfg.timeTag.trim();
        if (typeof cfg.timePattern === "string") {
          if (cfg.timePattern.trim()) new RegExp(cfg.timePattern.trim());
          s.timePattern = cfg.timePattern.trim();
        }
      }, "导入清洗与标签方案");
      clearSettingsDrafts(ui);
      ui.cleanSaveStatus = "✓ 已导入清洗与标签方案并完成保存核验。";
    });
  };
  const schemeRow = E("div", undefined, "sj-inline-row");
  ui.button(schemeRow, "导出清洗方案", () => {
    ui.download("story-journal-cleaning-scheme.json", {
      format: "story-journal-cleaning-scheme",
      version: 1,
      cleaning: {
        tagFilterMode: filterModeSelect.value,
        whitelistTags: whitelistInput.value.trim(),
        whitelistFallback: whitelistFallbackSelect.value,
        excludeTags: excludeTagsInput.value.trim(),
        timeTag: s.timeTag ?? "",
        timePattern: s.timePattern ?? "",
      },
    });
  });
  ui.button(schemeRow, "导入清洗方案", () => schemeFile.click());
  cleanSection.append(cleanActions, schemeRow, schemeFile, cleanPreviewOut);
  if (ui.cleanSaveStatus) {
    cleanSection.append(E("small", ui.cleanSaveStatus, "sj-save-ok"));
  }
  p.append(cleanSection);

  // =========================================================================
  // 3. 提醒设置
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
    "待整理回合累积到一定数量后提示，避免重复弹窗。",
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
  // 4. 保存方式与插入深度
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
  // 5. 低频功能整体收起（文件备份导入导出 / 窗口与日期排查 / 诊断与日志）
  // =========================================================================
  const transferBox = disclosure(p, "备份、导入与恢复（JSON 文件）");
  ui.transfer(transferBox);

  const troubleshoot = disclosure(p, "窗口与日期排查（低频）");
  troubleshoot.append(
    E(
      "small",
      "正常情况下日期与记忆长度由插件自动处理；已取消多回合打包切分，单回合摘要累计达到阈值 M 后可进入阶段大总结。",
      "sj-help",
    ),
  );
  const windowField = ui.field(
    troubleshoot,
    "模型保留最近完整正文回合数（滑动窗口 N）",
    s.window ?? 5,
    "number",
  );
  windowField.min = "0";
  const thresholdField = ui.field(
    troubleshoot,
    "大总结提醒阈值（已归档单回合摘要数 M）",
    s.consolidateThreshold ?? 20,
    "number",
  );
  thresholdField.min = "1";
  const timeAnchor = ui.field(
    troubleshoot,
    "剧情初始日期锚点（可选，YYYY / YYYY-MM / YYYY-MM-DD）",
    s.timeAnchor ?? "",
  );
  const tsRow = E("div", undefined, "sj-inline-row");
  ui.button(tsRow, "保存排查规则", () =>
    j.change(() => {
      const w = Number(windowField.value);
      const m = Number(thresholdField.value);
      if (!Number.isSafeInteger(w) || w < 0)
        throw Error("保留完整正文回合数须为非负整数");
      if (!Number.isSafeInteger(m) || m < 1)
        throw Error("大总结阈值 M 须为正整数");
      if (timeAnchor.value.trim() && !M.dateInfo(timeAnchor.value.trim()).value)
        throw Error("日期锚点格式无效");
      s.window = w;
      s.consolidateThreshold = m;
      s.batch = 1;
      s.timeAnchor = timeAnchor.value.trim();
    }, "排查规则设置"),
  );
  ui.button(tsRow, "选择排除楼层", () => ui.selectSources(troubleshoot));
  troubleshoot.append(tsRow);

  const diagBox = disclosure(p, "诊断与运行日志");
  if (!j.preview?.text) diagBox.append(E("p", j.preview?.emptyReason || "暂无上下文选材预览", "sj-help"));
  const ownership = disclosure(diagBox, "隐藏楼层归属（只读）");
  for (const row of j.hiddenOwnership?.() ?? []) {
    const owner = row.owner === "storyJournalHidden" ? "插件负责" : row.owner === "external" ? "非插件隐藏（不操作）" : "未隐藏";
    ownership.append(E("small", `第 ${row.index} 楼 · ${owner}${row.userinput ? " · userinput" : ""} · ${row.archived ? "回合已有摘要" : "回合未归档"}`, "sj-help"));
  }
  ui.diagnostics(diagBox);
}
