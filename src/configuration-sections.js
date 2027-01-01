import * as M from "./model.js";
import { probeNamedOutlets } from "./cache-guard.js";
import { resolveOutletPanelState } from "./chunk-cut-hook.js";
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

  inferRule,
} from "./presets.js";
import { E, disclosure } from "./ui-dom.js";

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

async function copyMacro(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const field = E("textarea");
    const focus = document.activeElement;
    field.style.cssText = "position:fixed;left:-9999px;opacity:0";
    field.value = text;
    try {
      document.body.append(field);
      field.select();
      return document.execCommand("copy");
    } catch { return false; }
    finally {
      field.remove();
      focus?.focus?.({ preventScroll: true });
    }
  }
}

export function mountCacheOptions(ui, anchor, localSave) {
  const j = ui.j, settings = j.db.settings;
  const probe = () => {
    try { return probeNamedOutlets(j.context(), settings.outletName); }
    catch { return null; }
  };
  const state = resolveOutletPanelState(settings, probe());
  const panel = E("div"), row = E("div", "", "sj-inline-row");
  panel.append(row);
  const named = ui.field(row, "Named Outlets", state.enabledPersisted, "checkbox");
  named.disabled = !state.supported;
  const copy = E("button", "复制宏");
  copy.type = "button";
  copy.title = state.macroText;
  copy.onclick = async () => {
    copy.textContent = await copyMacro(state.macroText) ? "已复制" : state.macroText;
  };
  row.append(copy);
  const cut = ui.field(row, "块级滑窗裁剪", settings.chunkCutEnabled === true, "checkbox");
  const status = E("small", "", "sj-cap-pill"), warning = E("small", "", "sj-help");
  warning.setAttribute("role", "status");
  row.append(status);
  panel.append(warning);
  function show(result) {
    status.textContent = result.degradedReason;
    status.hidden = !result.degradedReason;
    warning.textContent = result.warnings.length ? "请移除误放的宏 · " + result.warnings.join(" / ") : "";
    warning.hidden = !result.warnings.length;
  }
  show(state);
  named.onchange = () => show(resolveOutletPanelState(j.db.settings, probe()));
  localSave(panel, "保存缓存选项", async () => {
    const live = probe();
    await j.change(({ settings: next }) => {
      if (state.supported && !named.disabled && live?.supported) next.namedOutlets = named.checked;
      next.chunkCutEnabled = cut.checked;
    }, "保存缓存选项");
    show(resolveOutletPanelState(j.db.settings, live));
  });
  if (typeof anchor?.after === "function" && anchor.className === "sj-split-row") anchor.after(panel);
  else anchor.append(panel);
}

export function presetSection(ui, apiSection, localSave, readConnection) {
  const j = ui.j, s = j.db.settings;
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
  if (savedFixedPreset && !ui.drafts.has("settings::酒馆预设")) {
    presetSelect.value = savedFixedPreset;
  }

  const presetCollapse = disclosure(
    apiSection,
    "展开预设条目与插件提示词",
    !!ui.promptSaveStatus, "", "settings:preset",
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
      ui.drafts.set("settings::酒馆预设", chosenName);
    } else {
      selectedIds = enabledPresetIds(s, entries);
    }

    localRule = inferRule(entries, j.src.slice(-50));

    presetContent.append(
      E(
        "small",
        entries.length
          ? `已读取 ${entries.length} 条（仅改插件副本）`
          : chosenName
            ? `已选定「${chosenName}」（无可读条目）`
            : "无可读预设条目",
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
      ["floor", "楼层摘要提示词", s.prompt],
      [
        "manual",
        "手动总结提示词",
        "",
      ],
      ["month", "月度总结提示词", s.monthPrompt],
      ["year", "年度总结提示词", s.yearPrompt],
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

    const correction = disclosure(edits, "手动校正提取规则");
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

  return localSave(apiSection, "保存 API 与预设", async () => {
    const { apiMode, selectedProfile } = readConnection();
    await j.change(({ settings: s }) => {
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
  });
}
