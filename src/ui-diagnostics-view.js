import { exportDiagnosticText } from "./env-compat.js";
import { E, disclosure } from "./ui-dom.js";
import { paginateChunks } from "./ui-range.js";
import { exportPrecheck, completeExport, importConflicts } from "./transfer.js";
import { APP_VERSION } from "./version.js";
import * as M from "./model.js";

function getLazy(ui) {
  return ui.lazy ?? ui.ensureLazy?.();
}

export function renderTransferView(ui, p) {
  const j = ui.j;
  const exportRow = E("div", undefined, "sj-inline-row");
  const precheckBtn = ui.button(exportRow, "导出前检查与导出", async () => {
    await j.refresh();
    ui.exportPrecheckData = exportPrecheck(j);
    ui.exportStatusText = "";
    ui.render();
  });
  precheckBtn.className = "sj-btn-accent";
  ui.button(exportRow, "直接导出已有手账", () =>
    ui.download("story-journal.json", M.exportBook(j.db)),
  );
  const mdAuthorLabel = E("label", undefined, "sj-check-row");
  const mdAuthorInput = E("input");
  mdAuthorInput.type = "checkbox";
  mdAuthorInput.checked = !!ui.mdIncludeSecrets;
  mdAuthorInput.onchange = () => {
    ui.mdIncludeSecrets = !!mdAuthorInput.checked;
  };
  mdAuthorLabel.append(mdAuthorInput, E("span", "含秘密（作者视图）"));
  ui.button(exportRow, "导出 Markdown 手账", async () => {
    const loaded = await getLazy(ui).load("./journal-markdown.js");
    if (!loaded.ok || loaded.stale) return;
    const opts = {
      title: j.context?.()?.name2 || "今日说法",
      exportedAt: new Date().toISOString().slice(0, 10),
      includeQuotes: true,
      includeSecrets: !!ui.mdIncludeSecrets,
    };
    const blob = typeof loaded.mod.buildJournalMarkdownBlob === "function"
      ? loaded.mod.buildJournalMarkdownBlob(j.db, opts)
      : new Blob([loaded.mod.exportJournalMarkdown(j.db, opts)], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = E("a");
    a.href = url;
    a.download = opts.includeSecrets ? "story-journal-author.md" : "story-journal.md";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  exportRow.append(mdAuthorLabel);
  p.append(exportRow);

  if (ui.exportPrecheckData) {
    const pre = ui.exportPrecheckData;
    const box = E("section", undefined, "sj-precheck-card");
    box.append(
      E("h3", "导出预检查结果"),
      E("p", pre.summaryText),
      E(
        "small",
        `当前有效摘要：${pre.totalValidRecords} 条 · 待补摘要回合：${pre.pendingTurns.length} · 待更新阶段：${pre.stalePeriods.length} · 最少预计 API 调用：${pre.estimatedCalls} 次`,
        "sj-help",
      ),
    );
    const actRow = E("div", undefined, "sj-inline-row");
    ui.button(actRow, "不补全，直接导出当前已有", () => {
      ui.download("story-journal.json", M.exportBook(j.db));
      ui.exportStatusText = "✓ 已导出当前已有有效手账（未发起 API 调用）。";
      ui.exportPrecheckData = null;
      ui.render();
    });
    if (pre.pendingTurns.length || pre.stalePeriods.length) {
      const compBtn = ui.button(actRow, "确认按快照分批补全并导出", async () => {
        const res = await completeExport(j, { precheck: pre });
        if (res.status === "done" && res.pack) {
          ui.download("story-journal.json", res.pack);
          ui.exportStatusText = `✓ 已按快照补全并导出手账${res.draftIds?.length ? `（另有 ${res.draftIds.length} 份阶段总结草稿保留在「整理」待审阅）` : ""}。`;
          ui.exportPrecheckData = null;
        } else {
          ui.exportStatusText = `导出补全已暂停（快照 ${res.snapshotId}），可随时点击下方续传继续，不重复消耗额度。`;
        }
        ui.render();
      });
      compBtn.className = "sj-btn-accent";
      compBtn.disabled = j.busy || !j.isPluginEnabled?.();
    }
    ui.button(actRow, "关闭检查", () => {
      ui.exportPrecheckData = null;
      ui.render();
    });
    box.append(actRow);
    p.append(box);
  }

  // Resumable unfinished export snapshots
  const snapshots = (j.db?.exportSnapshots ?? []).filter(
    (x) => x && x.status !== "done",
  );
  if (snapshots.length) {
    const snapBox = E("section", undefined, "sj-precheck-card");
    snapBox.append(E("h3", "待续传的导出快照"));
    for (const snap of snapshots.slice(-3).reverse()) {
      const row = E("div", undefined, "sj-date-row");
      row.append(
        E(
          "span",
          `快照 ${snap.id.slice(0, 8)} · 状态：${snap.status} · 目标 ${snap.targets?.length ?? 0} 回合 / 阶段 ${snap.donePeriods?.length ?? 0}/${snap.periods?.length ?? 0}`,
        ),
      );
      const resumeBtn = ui.button(row, "继续补全并导出", async () => {
        const res = await completeExport(j, { snapshotId: snap.id });
        if (res.status === "done" && res.pack) {
          ui.download("story-journal.json", res.pack);
          ui.exportStatusText = "✓ 已从断点完成快照补全并导出。";
        } else {
          ui.exportStatusText = `快照 ${res.snapshotId} 已暂停，可稍后继续。`;
        }
        ui.render();
      });
      resumeBtn.className = "sj-btn-accent";
      resumeBtn.disabled = j.busy || !j.isPluginEnabled?.();
      snapBox.append(row);
    }
    p.append(snapBox);
  }

  if (ui.exportStatusText) {
    p.append(E("small", ui.exportStatusText, "sj-save-ok"));
  }

  const file = ui.field(p, "手账 JSON 文件", "", "file");
  file.accept = ".json";
  ui.button(p, "核验导入文件", async () => {
    const f = file.files?.[0];
    if (!f) throw Error("请先选择要导入的 JSON 文件");
    if (f.size > 20_000_000) throw Error("文件超过 20MB");
    const pack = JSON.parse(await f.text());
    const isV2Import =
      Number(pack?.schemaVersion ?? 0) >= 2 ||
      pack?.sourceFormat === "wi_projection" ||
      (pack?.format !== "story-journal" && Array.isArray(pack?.summaries));
    if (isV2Import) {
      const recMod = await getLazy(ui).load("./recovery-v2.js");
      if (!recMod.ok || recMod.stale) return;
      const preview = recMod.mod.previewImportDiff(j.db, pack, j.context().chat ?? []);
      if (preview.blocked) {
        ui.v2ImportPreview = null;
        ui.v2ImportDecisions = new Map();
        ui.exportStatusText = `高版本存档（v${preview.version}），已只读拦截，拒绝降级覆盖。`;
        ui.render();
        return;
      }
      ui.v2ImportPreview = preview;
      const secretRows = preview.secrets && preview.secrets.status !== "ABSENT"
        ? [...(preview.secrets.items ?? []), ...(preview.secrets.evidences ?? [])]
        : [];
      ui.v2ImportDecisions = new Map([
        ...preview.items.map((item) => [item.key, item.defaultDecision]),
        ...secretRows.map((row) => [row.key, row.defaultDecision]),
      ]);
      ui.render();
      return;
    }
    const conflicts = importConflicts(j.db, pack);
    if (conflicts.length) {
      const cBox = E("section", undefined, "sj-conflict-list");
      cBox.append(
        E("h3", `检测到 ${conflicts.length} 处历史记录冲突（已中止，未写入任何数据）`),
      );
      const list = E("div");
      cBox.append(list);
      const show = (page) => {
        const batch = paginateChunks(conflicts, page, 20);
        list.replaceChildren();
        for (const item of batch.items) {
          list.append(E("small",
            `[${item.collection}] 来源 ${item.origin} · 冲突字段：${(item.fields ?? []).join("、")}`,
            "sj-help"));
        }
        if (page > 1) ui.button(list, "上一页", () => show(page - 1));
        if (page < batch.totalPages) ui.button(list, "下一页", () => show(page + 1));
      };
      show(1);
      p.append(cBox);
      return;
    }
    const test = M.clone(j.db);
    const counts = M.importBook(test, pack);
    const d = E("section", undefined, "sj-precheck-card");
    d.append(
      E(
        "p",
        `核验通过（0 冲突）：将隔离导入 ${counts.records} 条往期摘要、${counts.archives} 份阶段总结、${counts.events} 条事件与 ${counts.anniversaries} 个重要日期至「往期历史记忆」，绝不进入新聊天待摘要队列。`,
      ),
    );
    const okBtn = ui.button(d, "确认隔离导入", () =>
      j.change((db) => M.importBook(db, pack), "隔离导入往期历史记忆"),
    );
    okBtn.className = "sj-btn-accent";
    p.append(d);
  });

  if (ui.v2ImportPreview) {
    const preview = ui.v2ImportPreview;
    const addCount = preview.items.filter((x) => x.status === "add").length;
    const conflictCount = preview.items.filter((x) => x.status === "conflict").length;
    const missingCount = preview.items.filter((x) => x.sourceState === "source_missing").length;

    const sheet = E("section", undefined, "sj-sheet");
    sheet.dataset.sjView = "import-preview";
    sheet.setAttribute("aria-label", "导入冲突");

    const bar = E("div", undefined, "sj-bar");
    bar.append(
      E("span", "导入预览", "sj-title"),
      E("span", `${addCount} 新增 · ${conflictCount} 冲突 · ${missingCount} 缺原文`, "sj-badge"),
    );
    const closeBtn = E("button", "×", "sj-icon-btn");
    closeBtn.type = "button";
    closeBtn.dataset.sjAct = "close";
    bar.append(closeBtn);
    sheet.append(bar);

    const list = E("ul", undefined, "sj-diff-list");
    list.dataset.sjList = "diffs";
    for (const item of preview.items) {
      const li = E("li", undefined, "sj-diff-card");
      li.dataset.key = item.key;

      const row = E("div", undefined, "sj-row");
      const floor = item.incoming?.floor ?? item.local?.floor;
      const dateLabel = item.incoming?.occurredDate ?? item.incoming?.toldDate ?? "";
      const keyText = [floor != null ? `#${floor}` : item.key, dateLabel === "unknown" ? "" : dateLabel].filter(Boolean).join(" · ");
      row.append(E("span", keyText, "sj-key"));
      if (item.local?.locked || item.local?.protected) {
        const lockedTag = E("span", "已锁", "sj-tag sj-tag--warn");
        lockedTag.dataset.tag = "locked";
        row.append(lockedTag);
      }
      if (item.sourceState === "source_missing") {
        const missTag = E("span", "缺原文", "sj-tag sj-tag--muted");
        missTag.dataset.tag = "source_missing";
        row.append(missTag);
      }
      li.append(row);

      if (item.fieldDiffs?.length) {
        const diffBox = E("div", undefined, "sj-field-diff");
        for (const d of item.fieldDiffs) {
          diffBox.append(
            E("span", d.local === "unknown" ? "—" : String(d.local ?? ""), "sj-val sj-val--local"),
            E("span", d.incoming === "unknown" ? "—" : String(d.incoming ?? ""), "sj-val sj-val--import"),
          );
        }
        li.append(diffBox);
      }

      const seg = E("div", undefined, "sj-seg");
      seg.setAttribute("role", "radiogroup");
      const currentDec = ui.v2ImportDecisions.get(item.key) ?? item.defaultDecision;
      for (const [dec, label] of [
        ["keep_local", "保留本地"],
        ["take_import", "采用导入"],
        ["archive_history", "归入往期"],
      ]) {
        const b = E("button", label);
        b.type = "button";
        b.setAttribute("role", "radio");
        b.dataset.dec = dec;
        b.setAttribute("aria-checked", String(currentDec === dec));
        seg.append(b);
      }
      li.append(seg);
      list.append(li);
    }
    const secretConflicts = preview.secrets && preview.secrets.status !== "ABSENT"
      ? [...(preview.secrets.items ?? []), ...(preview.secrets.evidences ?? [])].filter(
          (row) => row.status === "CONFLICT_MANUAL_PROTECTED" || row.status === "CONFLICT_AUTO_DIVERGED",
        )
      : [];
    for (const sRow of secretConflicts) {
      const li = E("li", undefined, "sj-diff-card");
      li.dataset.key = sRow.key;
      const row = E("div", undefined, "sj-row");
      const label = sRow.secretId ? `秘密 ${sRow.secretId}` : `知情 ${sRow.evidenceId}`;
      row.append(E("span", label, "sj-key"));
      if (sRow.status === "CONFLICT_MANUAL_PROTECTED") {
        const tag = E("span", "人工锁定", "sj-tag sj-tag--warn");
        tag.dataset.tag = "locked";
        row.append(tag);
      }
      li.append(row);
      const seg = E("div", undefined, "sj-seg");
      seg.setAttribute("role", "radiogroup");
      const currentDec = ui.v2ImportDecisions.get(sRow.key) ?? sRow.defaultDecision;
      for (const [dec, text] of [
        ["keep_local", "保留本地"],
        ["take_import", "采用导入"],
      ]) {
        const b = E("button", text);
        b.type = "button";
        b.setAttribute("role", "radio");
        b.dataset.dec = dec;
        b.setAttribute("aria-checked", String(currentDec === dec));
        seg.append(b);
      }
      li.append(seg);
      list.append(li);
    }
    sheet.append(list);

    const foot = E("div", undefined, "sj-bar sj-bar--sticky");
    const cancelBtn = E("button", "取消", "sj-btn");
    cancelBtn.type = "button";
    cancelBtn.dataset.sjAct = "cancel";
    const commitBtn = E("button", "应用合并", "sj-btn sj-btn-accent");
    commitBtn.type = "button";
    commitBtn.dataset.sjAct = "commit";
    foot.append(cancelBtn, commitBtn);
    sheet.append(foot);

    sheet.addEventListener("click", async (ev) => {
      const segBtn = ev.target?.closest?.("[data-dec]");
      if (segBtn) {
        const card = segBtn.closest("[data-key]");
        const key = card?.dataset?.key;
        if (!key) return;
        ui.v2ImportDecisions.set(key, segBtn.dataset.dec);
        for (const b of card.querySelectorAll?.("[data-dec]") ?? []) {
          b.setAttribute("aria-checked", String(b === segBtn));
        }
        return;
      }
      if (ev.target?.closest?.('[data-sj-act="close"], [data-sj-act="cancel"]')) {
        ui.v2ImportPreview = null;
        ui.v2ImportDecisions = new Map();
        ui.render();
        return;
      }
      if (ev.target?.closest?.('[data-sj-act="commit"]')) {
        commitBtn.disabled = true;
        const res = await j.commitV2Import(preview, ui.v2ImportDecisions);
        commitBtn.disabled = false;
        if (!res?.ok) {
          ui.exportStatusText =
            res?.error === "STALE_PREVIEW"
              ? "存档已变更，请重新预览"
              : res?.status === "rollback_verified"
                ? "导入失败，已核验恢复"
                : res?.status === "rollback_local_only"
                  ? "导入失败，仅恢复本地状态"
                  : `恢复失败，服务端状态待核验，已暂停自动操作（${res?.error ?? "ERROR"}）`;
        } else {
          ui.v2ImportPreview = null;
          ui.v2ImportDecisions = new Map();
          const ss = res.secretsStats;
          const sNote = ss
            ? `（秘密 ${ss.mergedItems} 项、证据 ${ss.mergedEvidences} 条${ss.downgradedUnverified ? `，${ss.downgradedUnverified} 条待核对` : ""}）`
            : "";
          ui.exportStatusText = `已应用 ${res.appliedCount ?? res.committedCount} 项合并${sNote}`;
        }
        ui.render();
      }
    });

    p.append(sheet);
  }
}

export function createEmptyTelemetry() {
  return { zoneATokens: 0, zoneBTokens: 0, prequelTokens: 0, budgetTokens: 0,
    prefixHit: null, prefixStreak: 0, watermarkFloor: -1 };
}

export function readPreviewTelemetry(preview) {
  const t = createEmptyTelemetry();
  if (!preview || preview.emptyReason || preview.selected === false || preview.text === "") return t;
  const split = preview.cacheSplit ?? preview;
  const count = (n, fallback = 0) => Number.isSafeInteger(n) && n >= 0 ? n : fallback;
  // 3.6 只计整段 token，按字符占比分摊，前传从易变区单独扣出。
  const a = typeof split.zoneAText === "string" ? split.zoneAText.length : 0;
  const body = split.zoneBText ?? preview.text;
  const b = typeof body === "string" ? body : "";
  const start = b.lastIndexOf('<prequel_memories readonly="true">');
  const end = start < 0 ? -1 : b.indexOf("</prequel_memories>", start);
  const past = end < 0 ? 0 : end + "</prequel_memories>".length - start;
  const total = count(preview.tokens);
  const share = n => Math.round(total * n / (a + b.length || 1));
  t.zoneATokens = count(split.zoneATokens ?? preview.zoneATokens, share(a));
  t.prequelTokens = count(preview.prequelTokens ?? split.prequelTokens, share(a + past) - share(a));
  t.zoneBTokens = count(split.zoneBTokens ?? preview.zoneBTokens,
    Math.max(0, total - t.zoneATokens - t.prequelTokens));
  t.budgetTokens = count(preview.budgetTokens ?? preview.capacity?.availableForMemory ?? preview.capacity?.configuredBudget);
  if (typeof split.prefixHit === "boolean") t.prefixHit = split.prefixHit;
  if (t.prefixHit) t.prefixStreak = count(split.prefixStreak);
  t.watermarkFloor = count(split.watermark?.frozenUpToFloor ?? split.watermarkFloor, -1);
  return t;
}

export function renderTelemetry(preview) {
  const t = readPreviewTelemetry(preview);
  const parts = [t.zoneATokens, t.zoneBTokens, t.prequelTokens];
  const scale = Math.max(1, t.budgetTokens, parts.reduce((a,b) => a+b));
  const line = ["稳定","召回","前传"].map((name,i) => name + " ~" + parts[i] + " tk");
  line.push(t.prefixHit === null ? "待采样" : t.prefixHit ? "前缀命中 连续 " + t.prefixStreak + " 次" : "前缀已刷新");
  if (t.watermarkFloor >= 0) line.push("冻结 #" + t.watermarkFloor);
  const cw = preview?.cacheWatermark;
  if ((cw?.level === "warn" || cw?.level === "critical") && Number.isFinite(cw.usageRatio)) {
    line.push("水位 " + Math.round(cw.usageRatio * 100) + "%" + (cw.level === "critical" ? "（建议封卷）" : ""));
  }
  const bar = E("div", null, "sj-budget-bar");
  bar.setAttribute?.("role", "img");
  bar.setAttribute?.("aria-label", "预算 " + t.budgetTokens + " tk · " + line.join(" · "));
  for (const n of parts) {
    const segment = E("span");
    segment.style?.setProperty?.("--sj-w", n * 100 / scale + "%");
    bar.append(segment);
  }
  return [bar, E("small", line.join(" · "))];
}

export function renderDiagnosticsView(ui, p) {
  p.append(
    E("h3", "健康检查"),
    E(
      "pre",
      JSON.stringify(
        { 版本: APP_VERSION, ...M.health(ui.j.db, ui.j.src) },
        null,
        2,
      ),
    ),
  );
  const bar = E("div", undefined, "sj-inline-row");
  ui.button(bar, "重新核验", () => ui.j.refresh());
  ui.button(bar, "核验保存", () => ui.j.save());
  ui.button(bar, "更新注入预览", () => ui.j.inject());
  const selfCheckOut = E("pre", "", "sj-self-check-out");
  selfCheckOut.hidden = true;
  ui.button(bar, "注入原因", async () => {
    const j = ui.j, epoch = j.epoch;
    const [result, { handoff }] = await Promise.all([
      getLazy(ui).load("./context-explain.js"), import("./handoff.js"),
    ]);
    if (!result.ok || result.stale || j !== ui.j || epoch !== j.epoch) return;
    const { explainContextSelection, summarizeExplanation, REASON_LABELS, selectedPrequels } = result.mod;
    const plan = await handoff(j, null, null, "dry_run", { explainPrequels: selectedPrequels });
    if (!plan || j !== ui.j || epoch !== j.epoch) return;
    const entries = explainContextSelection(j.db, j.src, plan, { redactEpistemic: true });
    const totals = Object.entries(summarizeExplanation(entries))
      .map(([code, count]) => REASON_LABELS[code] + " " + count).join(" · ");
    selfCheckOut.textContent = [totals || "暂无候选记忆", ...entries.map(e => {
      const floor = e.floorStart == null ? "—" : e.floorStart === e.floorEnd
        ? e.floorStart : e.floorStart + "–" + e.floorEnd;
      const cost = e.tokens != null ? " ≈" + e.tokens : e.neededExtraTokens ? " 约缺 " + e.neededExtraTokens : "";
      return "#" + floor + " " + REASON_LABELS[e.reasonCode] + cost;
    })].join("\n");
    selfCheckOut.hidden = false;
    copyCheckBtn.hidden = true;
  });
  const copyCheckBtn = ui.button(bar, "复制自检", () =>
    selfCheckOut.textContent ? exportDiagnosticText(selfCheckOut.textContent) : undefined,
  );
  copyCheckBtn.hidden = true;
  ui.button(bar, "运行自检", async () => {
    const panelRect = p.closest?.("dialog, .sj-panel")?.getBoundingClientRect?.() ?? p.getBoundingClientRect?.();
    const vv = globalThis.visualViewport;
    const visualViewport = vv
      ? { offsetLeft: vv.offsetLeft ?? 0, offsetTop: vv.offsetTop ?? 0, width: vv.width, height: vv.height }
      : null;
    const lazy = getLazy(ui);
    const [probeMod, thirdMod] = await Promise.all([
      lazy.load("./dom-probe-adapter.js"),
      lazy.load("./third-party-probe.js"),
    ]);
    if (!probeMod.ok || probeMod.stale || !thirdMod.ok || thirdMod.stale) return;
    const domDescriptors = probeMod.mod.collectThirdPartyDomDescriptors(globalThis.document, globalThis.window)
      .map((row) => ({ ...row, id: row.idSignature ?? row.classSignatures[0] }));
    const widgetOverlap = thirdMod.mod.classifyThirdPartyMounts(domDescriptors, panelRect).some(
      (m) => m.owner !== "story-journal" && m.overlaps,
    );
    const report = await ui.j.collectRuntimeSelfCheck({
      panelRect,
      visualViewport,
      widgetOverlap,
    });
    selfCheckOut.textContent = JSON.stringify(report, null, 2);
    selfCheckOut.hidden = false;
    copyCheckBtn.hidden = false;
  });
  ui.button(bar, "宿主契约体检", async () => {
    const lazy = getLazy(ui);
    const [probeMod, checkMod] = await Promise.all([
      lazy.load("./host-probe.js"),
      lazy.load("./runtime-self-check.js"),
    ]);
    if (!probeMod.ok || probeMod.stale || !checkMod.ok || checkMod.stale) return;
    const report = await probeMod.mod.runHostContractProbe({
      getContext: () => ui.j.context?.(),
      doc: globalThis.document,
      idb: globalThis.indexedDB,
      perf: globalThis.performance,
      win: globalThis,
    });
    const summary = checkMod.mod.summarizeHostProbe(report);
    ui._lastHostProbe = report;
    selfCheckOut.textContent = JSON.stringify({ summary, report }, null, 2);
    selfCheckOut.hidden = false;
    copyCheckBtn.hidden = false;
  });
  const acceptance = ui.button(bar, "真机验收", async () => {
    if (acceptance.disabled) return;
    acceptance.disabled = true;
    const epoch = ui.j.epoch;
    let timer;
    try {
      const loaded = await Promise.race([
        getLazy(ui).load("./e2e-runner.js"),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 10000); }),
      ]);
      if (loaded?.stale) return;
      if (!loaded?.ok) throw Error();
      const { report, oneLineMd } = await loaded.mod.runE2EAcceptance({ getContext: () => ui.j.context?.() });
      if (ui.destroyed || ui.j.epoch !== epoch) return;
      selfCheckOut.textContent = oneLineMd + "\n\n" + JSON.stringify(report, null, 2);
      selfCheckOut.hidden = false;
      copyCheckBtn.hidden = false;
    } catch {
      selfCheckOut.textContent = "[FAIL] 真机验收未完成，请重试";
      selfCheckOut.hidden = false;
      copyCheckBtn.hidden = true;
    } finally {
      clearTimeout(timer);
      acceptance.disabled = false;
    }
  });
  ui.button(bar, "申请持久存储", async () => {
    const loaded = await getLazy(ui).load("./storage-health.js");
    if (!loaded.ok || loaded.stale) return;
    const req = await loaded.mod.requestPersistentStorage();
    const snap = await loaded.mod.probeStorageHealth({
      getPrequelBackupCounts: () => {
        const refs = ui.j.db?.prequelRefs ?? ui.j.db?.prequels ?? [];
        const items = Array.isArray(refs) ? refs : Object.values(refs ?? {});
        const total = items.length;
        const backedUp = items.filter((x) => x?.backupEntryUid != null || x?.worldbookUid != null || x?.backedUp === true).length;
        return { total, backedUp };
      },
    });
    const summary = loaded.mod.summarizeStorageHealth(snap);
    selfCheckOut.textContent = JSON.stringify({ request: req, storage: summary }, null, 2);
    selfCheckOut.hidden = false;
    copyCheckBtn.hidden = false;
  });
  ui.button(bar, "导出脱敏诊断", async () => {
    const ctx = ui.j.context?.() ?? {};
    const ownRows = ui.j.hiddenOwnership?.() ?? [];
    const hiddenAudit = {
      pluginHidden: ownRows.filter((x) => x.owner === "storyJournalHidden").length,
      externalHidden: ownRows.filter((x) => x.owner === "external").length,
      systemFloors: (ui.j.src ?? []).filter((x) => x.isTrueSystem).length,
      visibleFloors: ownRows.filter((x) => x.owner === "visible").length,
    };
    const persistedBytes = new TextEncoder().encode(JSON.stringify(ui.j.db ?? {})).byteLength;
    const lazy = getLazy(ui);
    const [probeMod, diagMod] = await Promise.all([
      lazy.load("./dom-probe-adapter.js"),
      lazy.load("./diagnostics-export.js"),
    ]);
    if (!probeMod.ok || probeMod.stale || !diagMod.ok || diagMod.stale) return;
    const domDescriptors = probeMod.mod.collectThirdPartyDomDescriptors(globalThis.document, globalThis.window)
      .map(row => ({ ...row, id: row.idSignature ?? row.classSignatures[0] }));
    const res = diagMod.mod.buildSanitizedDiagnosticReport(
      ui.j.db,
      {
        pluginVersion: APP_VERSION,
        isSecureContext: Boolean(globalThis.isSecureContext),
        lockBackend: ui.j.tabCoord?.mode === "web-locks" ? "web_locks" : "local_storage_lease",
        isGroup: Boolean(ctx.groupId),
        viewportWidth: globalThis.innerWidth ?? 0,
        chatFloors: Array.isArray(ctx.chat) ? ctx.chat.length : 0,
        entityNames: (ui.j.db?.entityRegistry?.items ?? []).map((e) => e?.name).filter(Boolean),
      },
      {
        domDescriptors,
        journalRect: p.closest?.("dialog, .sj-panel")?.getBoundingClientRect?.() ?? p.getBoundingClientRect?.(),
        persistedBytes,
        hiddenAudit,
        recentHandoffMs: ui.j.preview?.elapsedMs != null ? [ui.j.preview.elapsedMs] : [],
        recentErrors: [],
        ...(ui._lastHostProbe ? { hostProbe: ui._lastHostProbe } : {}),
      },
    );
    if (!res.ok) throw Error(`诊断报告已阻断（${res.blockedReason}）`);
    if (!probeMod.mod.assertNoSensitiveLeak(res.json)) throw Error("诊断报告未通过敏感信息检查");
    await exportDiagnosticText(res.json);
  });
  p.append(bar, selfCheckOut);

  // Read-only hidden floor ownership inspection (#1)
  if (typeof ui.j.hiddenOwnership === "function") {
    const items = ui.j.hiddenOwnership();
    const ownedCount = items.filter((x) => x.owner === "storyJournalHidden").length;
    const extCount = items.filter((x) => x.owner === "external").length;
    const ownBox = disclosure(
      p,
      `楼层隐藏归属排查（只读 · 手账负责 ${ownedCount} / 非手账隐藏 ${extCount}）`,
      false,
      "sj-ownership-list",
      "diag:hidden-ownership",
    );
    ownBox.append(
      E("small", "只读排查，不触碰非手账隐藏楼层。", "sj-help"),
    );
    const hiddenRows = items.filter((x) => x.hidden);
    if (!hiddenRows.length) {
      ownBox.append(E("small", "暂无隐藏楼层", "sj-help"));
    } else {
      for (const row of hiddenRows.slice(0, 60)) {
        const badge =
          row.owner === "storyJournalHidden"
            ? "手账负责隐藏"
            : "非手账隐藏（酒馆/其他扩展）";
        ownBox.append(
          E(
            "small",
            `第 ${row.index} 楼${row.userinput ? "（userinput）" : ""} · ${badge}${row.archived ? " · 已归档" : ""}`,
            "sj-help",
          ),
        );
      }
    }
  }

  p.append(
    E("h3", "最近保存读回状态"),
    E(
      "pre",
      JSON.stringify(
        ui.j.lastSave ?? { 说明: "本次打开尚未执行保存读回" },
        null,
        2,
      ),
    ),
    E("h3", "最近上下文选材预览"),
    ...renderTelemetry(ui.j.preview),
    ...(ui.j.preview?.emptyReason
      ? [E("small", `当前未注入原因：${ui.j.preview.emptyReason}`, "sj-save-ok")]
      : []),
    E(
      "pre",
      JSON.stringify(
        ui.j.preview ?? { 说明: "尚未生成上下文预览" },
        null,
        2,
      ),
    ),
    E(
      "small",
      "以上预览仅表示插件选材结果，不等同模型或服务端实际收到的完整请求。",
      "sj-help",
    ),
  );

  const filter = ui.field(p, "日志筛选", "");
  const list = E("pre");
  const update = () => {
    list.textContent = (ui.j.db.logs ?? [])
      .filter(
        (x) =>
          !filter.value ||
          x.type.includes(filter.value) ||
          x.text.includes(filter.value),
      )
      .map((x) => `${new Date(x.at).toLocaleString()} [${x.type}] ${x.text}`)
      .join("\n");
  };
  filter.oninput = update;
  update();
  p.append(list);
  const logRow = E("div", undefined, "sj-inline-row");
  ui.button(logRow, "复制日志", () => ui.copyText(list.textContent, p));
  ui.button(logRow, "导出日志", () =>
    ui.download("journal-log.json", ui.j.db.logs),
  );
  ui.button(logRow, "清理日志", () =>
    ui.j.change((db) => (db.logs = []), "清理日志"),
  );
  p.append(logRow);
}
