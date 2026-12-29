import { backupPrequelToWorldbook, PREQUEL_BADGE_MAP } from "./ui-v32-closures.js";
import { buildPrequelBundle } from "./prequel-bundle.js";
import { detectEnvCapabilities } from "./env-compat.js";
import { prequelStore } from "./prequel-store.js";
import { prequelWarmup } from "./context-prequel.js";
import { validatePrequelRefs } from "./prequel.js";
import { measureDbStorageBreakdown, planStorageSlimming, runSealAndSlimTx } from "./storage-slimming.js";
import { cleanPlaceholder } from "./epistemic.js";
import * as M from "./model.js";
import { rollbackMigrationSnapshot } from "./recovery-v2.js";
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
import { mirrorWorld, worldBackup } from "./mirrors.js";
import { estimateFastTokenBounds } from "./derived-cache.js";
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
  row.append(input, E("span", label));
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

function storageBar(ui, box, current) {
  const j = ui.j, bar = E("div", null, "sj-slim-bar");
  let busy = false;
  function render(confirm = false) {
    bar.remove?.();
    if (typeof bar.replaceChildren === "function") bar.replaceChildren();
    else if (Array.isArray(bar.children)) bar.children.length = 0;
    if (!box.open || !current()) return;
    const db = j.db, revision = db.revision, hostApi = j.context();
    const { level, ratio } = measureDbStorageBreakdown(db);
    const plan = planStorageSlimming(db, hostApi.chat);
    if (level === "ok" && !plan.reclaimableBytes) return;
    const size = (plan.reclaimableBytes / 1024).toFixed(1) + " KB";
    const label = E("span", confirm && plan.eligible
      ? `封存 #${plan.floorRange.join("–#")} → 释放 ${size}`
      : `存储 ${Math.round(ratio * 100)}% · 可释 ${size}`);
    label.title = label.textContent;
    bar.append(label);
    box.querySelector("summary").after(bar);
    const button = (text, click) => {
      const b = E("button", text);
      b.type = "button";
      b.onclick = click;
      bar.append(b);
      return b;
    };
    if (!confirm || !plan.eligible) {
      button("封卷瘦身", () => render(true)).disabled = !plan.reclaimableBytes || busy;
      return;
    }
    const worldName = db.settings.worldName?.trim();
    const live = () => current() && j.db === db && db.revision === revision &&
      db.settings.worldName?.trim() === worldName && !j.busy;
    const assertEpoch = () => {
      if (!live() || JSON.stringify(planStorageSlimming(db, j.context().chat)) !== JSON.stringify(plan))
        throw Error("存档已变化，请重新确认");
    };
    const submit = button("确认封卷", () => ui.run(async () => {
      if (busy) return;
      if (!worldName) throw Error("请先设置备份世界书");
      if (typeof hostApi?.loadWorldInfo !== "function" || typeof hostApi?.saveWorldInfo !== "function")
        throw Error("当前酒馆不支持世界书备份，暂不删减记录");
      busy = submit.disabled = cancel.disabled = true;
      try {
        await runSealAndSlimTx({
          getSnapshot: () => db, assertEpoch,
          commitDb: (next, { reason }) => j.change(target => {
            assertEpoch();
            target.records = next.records;
            target.archives = next.archives;
            target.tombstones = next.tombstones;
            target.settings.prequelRefs = next.settings.prequelRefs;
            prequelWarmup.invalidate(j);
          }, reason, {}), // Avoid copying sealed records back into the persistent undo log.
        }, plan, {
          saveBundleToIdb: async bundle => await prequelStore.put(bundle) && prequelStore.mode === "indexedDB",
          readBundleFromIdb: async key => {
            const value = await prequelStore.get(key);
            return prequelStore.mode === "indexedDB" ? value : null;
          },
          writeWorldInfoBackup: options => backupPrequelToWorldbook({
            ...options, worldName, hostApi, current: live,
          }),
        });
      } finally {
        busy = false;
        render();
      }
    }));
    const cancel = button("取消", () => render());
  }
  box.addEventListener("toggle", () => render());
  return render;
}

function prequelPanel(ui, parent, current) {
  const j = ui.j;
  const box = disclosure(parent, "前传卷", false, "sj-prequel", "settings:prequel");
  const updateStorage = storageBar(ui, box, current);
  const actions = E("div", null, "sj-pq-row"), rows = E("div");
  const select = E("select");
  select.setAttribute("aria-label", "前传卷");
  const refs = () => j.db.settings.prequelRefs ?? [];
  const title = t => Array.from(cleanPlaceholder(t) ?? "前传卷").slice(0, 24).join("");
  async function save(next) {
    if (!current()) return;
    next = next.map((r, i) => ({ ...r, order: next.length - i }));
    if (!validatePrequelRefs(next)) throw Error("前传卷引用无效");
    await j.change(({ settings }) => {
      settings.prequelRefs = next;
      prequelWarmup.invalidate(j);
    }, "前传卷");
    if (current()) await refresh();
  }
  ui.button(actions, "生成", async () => {
    if (!current()) return;
    const b = await buildPrequelBundle(j.db, { title: title(j.context().name2) });
    if (!current()) return;
    if (!b.payload.records.length) throw Error("没有可用的前传记录");
    if (!await prequelStore.put(b)) throw Error("前传卷过大");
    if (current()) await refresh(b.bundleId);
  }).disabled = !current();
  actions.append(select);
  const mount = ui.button(actions, "挂载", async () => {
    const b = await prequelStore.get(select.value);
    if (!current() || !b || refs().length >= 3 || refs().some(r => r.sourceKey === b.bundleId)) return;
    await save([...refs(), {
      refId: b.contentHash.slice(0, 24), title: title(b.payload.title),
      sourceKey: b.bundleId, sourceType: "external_snapshot_ref", entryPrefix: "pq",
      contentHash: b.contentHash, charBindingKey: j.db.bookId, enabled: true, maxBudgetRatio: 0.25,
    }]);
  });
  mount.disabled = true;
  box.append(actions, rows);
  let sequence = 0;
  async function refresh(selected) {
    updateStorage();
    const ticket = ++sequence;
    if (refs().length && current()) await prequelWarmup.warmup(j);
    const all = await prequelStore.list();
    if (!current() || ticket !== sequence) return;
    select.replaceChildren();
    rows.replaceChildren();
    const items = refs();
    if (!validatePrequelRefs(items)) return;
    for (const b of all) {
      if (items.some(r => r.sourceKey === b.bundleId)) continue;
      const opt = E("option", title(b.title) + " · " + b.contentHash.slice(0, 6));
      opt.value = b.bundleId;
      opt.selected = selected === b.bundleId;
      select.append(opt);
    }
    select.disabled = mount.disabled = items.length >= 3 || !select.children.length;
    items.forEach((ref, i) => {
      const row = E("div", null, "sj-pq-row");
      const check = E("input");
      check.type = "checkbox";
      check.setAttribute("aria-label", "启用" + title(ref.title));
      check.checked = ref.enabled;
      check.onchange = () => ui.run(() => save(items.map(r => r === ref ? { ...r, enabled: check.checked } : r)));
      row.append(check, E("span", title(ref.title)));
      const local = all.some(b => b.bundleId === ref.sourceKey && b.contentHash === ref.contentHash);
      let code = prequelWarmup.recoveryStatus(j)?.[ref.refId];
      if (!local && code === "idb_hit") code = "missing_unverified";
      const badge = PREQUEL_BADGE_MAP[code] ?? (local ? PREQUEL_BADGE_MAP.idb_hit : PREQUEL_BADGE_MAP.missing_unverified);
      const state = E("small", badge.label, badge.tone === "ok" ? "sj-pill" : "sj-pq-missing");
      state.dataset.tone = badge.tone;
      state.setAttribute("role", "status");
      row.append(state);
      if (badge.action) {
        const label = { backup: "备份世界书", rebackup: "重备份", retry: "重试读取" }[badge.action];
        const live = () => current() && ticket === sequence && refs().includes(ref);
        ui.button(row, label, async () => {
          if (!live()) return;
          const worldName = j.db.settings.worldName?.trim();
          const hostApi = j.context();
          const bundle = await prequelStore.get(ref.sourceKey);
          if (!live()) return;
          if (badge.action === "retry" || !bundle) {
            if (!bundle && worldName && hostApi.loadWorldInfo) {
              const recovered = await prequelStore.recover(ref, () => hostApi.loadWorldInfo(worldName));
              if (live() && recovered.bundle) await prequelStore.put(recovered.bundle);
            }
            if (!live()) return;
            prequelWarmup.invalidate(j);
            return refresh();
          }
          if (!worldName) {
            state.textContent = "请设置世界书";
            return;
          }
          const result = await backupPrequelToWorldbook({ worldName, bundle, ref, hostApi, current: live });
          if (live()) state.textContent = result.ok ? "已备份" : ({
            WI_EDITOR_BUSY: "编辑器使用中", WI_READBACK_MISMATCH: "读回不一致",
          }[result.code] ?? "备份失败");
        });
      }
      for (const [label, n] of [["上移", i - 1], ["下移", i + 1]]) {
        ui.button(row, label, () => {
          const next = items.slice();
          [next[i], next[n]] = [next[n], next[i]];
          return save(next);
        }).disabled = !items[n];
      }
      ui.button(row, "卸载", () => save(items.filter(r => r !== ref)));
      rows.append(row);
    });
  }
  void refresh();
}

export function configuration(ui, p) {
  const j = ui.j,
    s = j.db.settings;
  const { owner, epoch } = j;
  const current = () => ui.j === j && j.epoch === epoch && j.owner === owner &&
    j.identity() === owner && j.hasActiveChat() && !ui.isReadonly();
  let saving = false;
  let saveApiBtn;
  // ui.run 在 revision 变化后会清空整页草稿。这里只更新本组反馈，保留输入节点与选区。
  function localSave(parent, title, action) {
    const button = E("button", title, "sj-btn-accent");
    const status = E("small", "", "sj-help");
    status.setAttribute("role", "status");
    button.type = "button";
    button.disabled = !current();
    button.onclick = async () => {
      if (saving || button.disabled || !current()) return;
      saving = button.disabled = true;
      status.textContent = "保存中…";
      try {
        await action();
        if (current()) status.textContent = j.saved ? "已保存并核验" : "未核验，请查看诊断";
      } catch (error) {
        if (current()) status.textContent = error.message || "保存失败";
      } finally {
        saving = false;
        button.disabled = !current();
        if (current() && (button === saveApiBtn || saveApiBtn.disabled)) syncProfileVisibility();
      }
    };
    parent.append(button, status);
    return button;
  }

  // =========================================================================
  // 0. 插件总开关（启用 / 不启用插件）
  // =========================================================================
  const powerSection = E("section");
  powerSection.append(E("h2", "插件运行状态"));
  const disableSwitch = switchRow(
    ui,
    powerSection,
    "启用今日说法",
    j.isPluginEnabled?.(),

  );
  disableSwitch.onchange = () => {
    ui.run(() => j.setPluginEnabled(disableSwitch.checked));
  };
  p.append(powerSection);

  let rollbackStrip;
  if (j.db?.migrationRollback?.rawJson && !ui.isReadonly()) {
    const rb = j.db.migrationRollback;
    const strip = E("div", undefined, "sj-inline-strip");
    strip.dataset.sjRollback = "true";
    const ver = E("span", `v${rb.fromVersion} → v${rb.toVersion} 快照`, "sj-mono");
    ver.dataset.sjRollbackVer = "true";
    strip.append(ver);
    const rbBtn = ui.button(strip, "回退旧版", async () => {
      const restored = rollbackMigrationSnapshot(j.db);
      j.db = restored;
      await j.save();
      ui.render();
    });
    rbBtn.className = "sj-btn-danger";
    rbBtn.dataset.sjAct = "rollback-schema";
    rollbackStrip = strip;
  }

  const chat = disclosure(p, "当前聊天设置", false, "sj-chat-settings", "settings:chat");
  const protection = E("small", "", "sj-help");
  chat.append(protection);
  const showWindow = () => {
    const floors = j.windowState().windowFloors;
    protection.textContent = "当前保留最近 " + j.db.settings.window + " 回合正文 · " +
      (floors.length ? "保护第 " + floors[0].index + "–" + floors.at(-1).index + " 楼" : "暂无保护楼层");
  };
  showWindow();
  const windowField = ui.field(chat, "最近保留完整正文回合 N", s.window ?? 5, "number");
  windowField.min = "0";
  const threshold = ui.field(chat, "大总结阈值 M", s.consolidateThreshold ?? 20, "number");
  threshold.min = "1";
  const anchor = ui.field(chat, "剧情初始日期", s.timeAnchor ?? "");
  anchor.placeholder = "YYYY / YYYY-MM / YYYY-MM-DD";
  const autoHide = switchRow(ui, chat, "自动隐藏正文", s.autoHide ?? true);
  const actions = E("div", undefined, "sj-inline-row");
  const exclude = ui.button(actions, "选择排除楼层", () => {
    if (current()) ui.selectSources(chat);
  });
  exclude.disabled = !current();
  localSave(actions, "保存设置", async () => {
    const window = Number(windowField.value), consolidateThreshold = Number(threshold.value);
    const timeAnchor = anchor.value.trim();
    if (!String(windowField.value).trim() || !Number.isSafeInteger(window) || window < 0)
      throw Error("保留回合数须为非负整数");
    if (!Number.isSafeInteger(consolidateThreshold) || consolidateThreshold < 1)
      throw Error("大总结阈值须为正整数");
    if (timeAnchor && (!/^\d{4}(-\d{2}){0,2}$/.test(timeAnchor) || !M.dateInfo(timeAnchor).value))
      throw Error("剧情初始日期无效");
    await j.change(({ settings }) => {
      Object.assign(settings, { window, consolidateThreshold, timeAnchor, autoHide: autoHide.checked });
    }, "保存当前聊天设置");
    if (current()) showWindow();
  });
  chat.append(actions);

  // =========================================================================
  // 1. API 与预设（修复预设选择持久化 + 多段提示词混版检测与真实落盘）
  // =========================================================================
  const apiSection = E("section");
  apiSection.append(E("h2", "API 与预设"));

  let apiMode = s.apiMode ?? (s.profile ? "profile" : "follow");

  let selectedProfile = s.profile ?? "";

  const apiModeGroup = E("div", undefined, "sj-radio-group");

  const profileHolder = E("div", undefined, "sj-sub-panel");

  const connectionStatus = E("small", "", "sj-help");
  connectionStatus.setAttribute("role", "status");
  const profileSelect = E("select");
  const profileLabel = E("label", "选择独立连接配置");
  profileLabel.append(profileSelect);
  profileHolder.append(profileLabel, connectionStatus);
  const syncProfileVisibility = () => {
    profileHolder.hidden = apiMode === "follow";
    const info = j.listConnections(selectedProfile);
    const messages = {
      loading: "等待酒馆设置加载",
      disabled: "请启用酒馆连接管理器",
      empty: "请先在酒馆连接管理器创建方案，再刷新列表",
      unsupported: "暂无支持独立请求的方案",
      serviceMissing: "连接管理器缺少独立请求服务",
      readError: "读取连接列表失败，请重试",
      invalidBinding: "原连接已失效，请重新选择",
      ready: info.canSend ? "独立方案可用" : "请选择独立连接",
    };
    const valid = apiMode === "follow" ||
      (apiMode === "profile" && !!selectedProfile && info.state === "ready" && info.canSend);
    connectionStatus.dataset.state = info.state;
    connectionStatus.textContent = apiMode !== "profile" && apiMode !== "follow"
      ? "连接模式无效，请重新选择" : messages[info.state];
    profileSelect.replaceChildren();
    for (const item of [{ id: "", name: "请选择独立连接" }, ...info.profiles]) {
      const option = E("option", item.model ? item.name + "（" + item.model + "）" : item.name);
      option.value = item.id;
      profileSelect.append(option);
    }
    profileSelect.value = info.bindingValid ? selectedProfile : "";
    profileSelect.disabled = !info.profiles.length || !current();
    if (saveApiBtn) saveApiBtn.disabled = !valid || !current() || saving;
    return valid;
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
    "使用独立 API",
    apiMode === "profile",
    (v) => {
      apiMode = v;
      syncProfileVisibility();
    },
  );
  apiSection.append(apiModeGroup);

  profileSelect.onchange = () => {
    selectedProfile = profileSelect.value;
    syncProfileVisibility();
  };
  const refresh = E("button", "刷新连接列表");
  refresh.type = "button";
  refresh.onclick = () => {
    if (current()) syncProfileVisibility();
  };
  profileHolder.append(refresh);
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

  saveApiBtn = localSave(apiSection, "保存 API 与预设", async () => {
    if (!syncProfileVisibility()) throw Error("请确认连接配置");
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
  syncProfileVisibility();
  p.append(apiSection);

  // =========================================================================
  // 2. 正文清洗
  const cleanSection = E("section", undefined, "sj-clean-settings");
  cleanSection.append(E("h2", "正文清洗"));
  const filterModeSelect = ui.select(
    cleanSection,
    "发送过滤方式",
    s.tagFilterMode ?? "blacklist",
    [
      ["blacklist", "发送全文并剔除干扰标签（默认）"],
      ["whitelist", "仅发送白名单标签内的正文"],
    ],
  );
  const whitelistInput = ui.field(
    cleanSection,
    "白名单标签（逗号分隔）",
    s.whitelistTags ?? "",
  );
  const whitelistFallbackSelect = ui.select(
    cleanSection,
    "楼层不含白名单标签时的处理",
    s.whitelistFallback ?? "cleaned",
    [
      ["cleaned", "回退为清洗后全文"],
      ["strict", "严格跳过未命中白名单的楼层"],
    ],
  );
  const excludeTagsInput = ui.field(
    cleanSection,
    "剔除干扰标签（逗号分隔）",
    s.excludeTags ?? M.defaults.excludeTags,
  );


  const syncCleanVisibility = () => {
    const isWL = filterModeSelect.value === "whitelist";
    whitelistInput.parentElement.hidden = !isWL;
    whitelistFallbackSelect.parentElement.hidden = !isWL;
  };
  filterModeSelect.onchange = syncCleanVisibility;
  syncCleanVisibility();

  localSave(cleanSection, "保存正文清洗配置", () => {
    if (filterModeSelect.value === "whitelist" && !whitelistInput.value.trim())
      throw Error("请填写白名单标签");
    return j.change(({ settings }) => {
      settings.tagFilterMode = filterModeSelect.value;
      settings.whitelistTags = whitelistInput.value.trim();
      settings.whitelistFallback = whitelistFallbackSelect.value;
      settings.excludeTags = excludeTagsInput.value.trim();
    }, "保存正文清洗配置");
  });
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

  );
  const remContext = switchRow(
    ui,
    remindSection,
    "上下文偏长时提醒整理成总结",
    s.reminderContext !== false,

  );
  const remManual = switchRow(
    ui,
    remindSection,
    "未开启自动摘要时提醒手动整理",
    s.reminderManual !== false,

  );
  ui.button(remindSection, "保存提醒设置", () =>
    j.change(({ settings: s }) => {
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
  const compact = switchRow(ui, deliverySection, "紧凑注入", s.compactHandoff === true);
  if (s.compactHandoff === true && j.preview?.text) {
    const { estTok } = estimateFastTokenBounds(j.preview.text);
    const bytes = new TextEncoder().encode(j.preview.text).byteLength;
    const summary = E("small", `${bytes} B · 约 ${estTok} Token`, "sj-help");
    summary.style.marginBlock = "4px";
    summary.style.whiteSpace = "nowrap";
    summary.style.overflow = "hidden";
    summary.style.textOverflow = "ellipsis";
    summary.style.color = "var(--SmartThemeBodyColor)";
    deliverySection.append(summary);
  }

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
        E("small", "该世界书中未找到今日说法专属备份条目。", "sj-help"),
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
        ? "随聊天存档保存，按下方位置与深度插入。"
        : modeSelect.value === "world"
          ? "仅管理专属条目，位置沿用世界书设置。"
          : "仅更新专属区域；仅存记忆文本，不可作完整备份。";
  };
  modeSelect.onchange = syncModeUI;
  syncModeUI();

  ui.button(deliverySection, "保存并应用保存方式", () =>
    j.change(({ settings: s }) => {
      if (modeSelect.value === "world" && !worldInput.value.trim())
        throw Error("请填写目标 User 世界书名称");
      const d = Number(depthInput.value);
      if (!Number.isSafeInteger(d) || d < 0) throw Error("插入深度须为非负整数");
      s.deliveryMode = modeSelect.value;
      s.compactHandoff = compact.checked;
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
  // 5. 文件备份导入导出与诊断日志
  // =========================================================================
  const transferBox = disclosure(p, "备份、导入与恢复", false, "", "settings:transfer");
  if (rollbackStrip) transferBox.append(rollbackStrip);
  prequelPanel(ui, transferBox, current);
  ui.transfer(transferBox);

  const diagBox = disclosure(p, "诊断与运行日志", false, "", "settings:diagnostics");
  const rtMode = j.tabCoord?.getRuntimeMode?.();
  const envCaps = detectEnvCapabilities({
    isSecureContext: globalThis.isSecureContext !== false,
    hasSubtle: Boolean(globalThis.crypto?.subtle),
    hasWebLocks: Boolean(globalThis.navigator?.locks?.request),
    hasStorage: Boolean(j.tabCoord?.mode !== "memory"),
  });
  const lockMode = rtMode?.lockMode ?? envCaps.lockMode;
  if (lockMode === "storage_lease" || lockMode === "memory_only") {
    diagBox.append(E("span", lockMode === "storage_lease" ? "HTTP 租约" : "仅本页锁", "sj-env-badge"));
  }
  if (!j.preview?.text) diagBox.append(E("p", j.preview?.emptyReason || "暂无上下文选材预览", "sj-help"));
  const stats = E("p", "", "sj-help");
  diagBox.append(stats);
  const updateStats = () => {
    const rows = j.hiddenOwnership();
    const owned = rows.filter(row => row.owner === "storyJournalHidden");
    const external = rows.filter(row => row.owner === "external").length;
    const gaps = new Set(j.preview?.gapSourceIds ?? []);
    const missing = owned.filter(row => gaps.has(row.sourceId) || !row.archived);
    stats.textContent = "共 " + rows.length + " 楼 · 插件隐藏 " + owned.length +
      " · 外部隐藏 " + external + " · 异常缺口 " + missing.length +
      (missing.length ? "（楼号 " + missing.slice(0, 10).map(row => row.index).join("、") +
        (missing.length > 10 ? "…" : "") + "）" : "") +
      (j.preview?.gapSourceIds ? "" : " · 尚未核验上下文覆盖");
  };
  updateStats();
  diagBox.ontoggle = () => { if (diagBox.open) updateStats(); };
  const more = disclosure(diagBox, "详细诊断与日志", false, "", "settings:logs");
  more.ontoggle = () => {
    if (more.open && more.children.length === 1) ui.diagnostics(more);
  };
}
