import { E } from "./ui-dom.js";
import { activeBranchId } from "./model-core.js";
import { cleanPlaceholder } from "./epistemic.js";
import { evaluateSecretAccess, readSecrets, upsertSecretEvidence } from "./secrets.js";
import {
  canUndoSecretTx,
  recordManualJudgment,
  removeSecretEvidenceTx,
  runSecretTransaction,
  undoLastSecretTx,
} from "./secrets-tx.js";
import { extractSecretCandidatesZeroApi } from "./secrets-candidates.js";

const sessions = new WeakMap();
const labels = { known: "已知", heard: "听说", unaware: "不知情", unverified: "待核实" };
const clean = value => cleanPlaceholder(value)?.replace(/\bunknown\b/gi, "").trim() || "";
function valid(id) {
  if (typeof id !== "string" && !Number.isFinite(id)) return false;
  const text = cleanPlaceholder(id)?.normalize("NFKC");
  return !!text && !/^(?:0|nan|匿名|无|未指定|未设置|[-?]+|\{\{.*\}\})$|\bunknown\b/i.test(text);
}

function button(text, action, pressed) {
  const b = E("button", text);
  b.type = "button";
  b.onclick = action;
  if (pressed != null) b.setAttribute("aria-pressed", String(pressed));
  return b;
}

function search(label, value, update) {
  const input = E("input");
  Object.assign(input, { type: "search", placeholder: label, value });
  input.setAttribute("aria-label", label);
  input.oninput = () => update(input.value);
  return input;
}

function scope(j) {
  const c = j.context();
  return [j.owner, j.epoch, c.chatId, c.groupId, activeBranchId(j.db), c.chat?.length ?? j.src?.length ?? 0];
}

function resolveDisabledMembers(ctx, person, groupId) {
  const group = ctx.groups?.find?.(g => groupId != null && String(g.id) === String(groupId));
  const disabledMembers = [...(group?.disabled_members ?? []), ...(ctx.disabledMembers ?? [])];
  // Registry IDs may include a char: prefix which the host avatar list omits.
  const key = x => String(x?.avatar ?? x ?? "").split(/[\\/]/).pop().normalize("NFKC").toLowerCase();
  const avatar = key(person.avatarKey || String(person.id).replace(/^char:/, ""));
  const muted = disabledMembers.map(key);
  if (muted.includes(avatar) || muted.some(m => m.replace(/\.[^.]+$/, "") === key(person.name)) ||
      ctx.characters?.some?.(c => key(c.name) === key(person.name) && muted.includes(key(c)))) {
    disabledMembers.push(person.id);
  }
  return disabledMembers;
}

function sortEvents(list) {
  return [...list].sort((a, b) => {
    const af = Number.isInteger(a.effectiveFloor) ? a.effectiveFloor : Number.MAX_SAFE_INTEGER;
    const bf = Number.isInteger(b.effectiveFloor) ? b.effectiveFloor : Number.MAX_SAFE_INTEGER;
    return af - bf;
  });
}

function inspect(ui, stamp, floor) {
  const current = scope(ui.j);
  if (stamp.some((v, i) => v !== current[i])) return;
  ui.inspectScope = stamp;
  ui.inspectFloor = floor;
  ui.view = "handbook";
  ui.render();
  const panel = ui.root?.querySelector?.(".sj-entities");
  if (panel) {
    panel.open = true;
    panel.scrollIntoView?.({ block: "start" });
  }
}

function timeline(ui, stamp, events, people, { canEdit = false, onDeleteEvidence } = {}) {
  const list = E("ol", null, "sj-ev-timeline");
  const name = id => people.get(id)?.name || clean(id);
  for (const ev of events) {
    const floor = ev.effectiveFloor;
    const hasFloor = Number.isInteger(floor) && floor >= 0;
    const from = valid(ev.relayedBy) ? name(ev.relayedBy) : "";
    const path = (from ? from + " → " : "") + name(ev.entityId);
    const prefix = hasFloor ? "#" + floor : "全局";
    const row = E("li", prefix + " · " + path + " · " + (labels[ev.kind] ?? labels.unverified));
    if (hasFloor) row.append(button("回看 #" + floor, () => inspect(ui, stamp, floor)));
    if (canEdit && ev.evidenceId && onDeleteEvidence) {
      row.append(button("删依据", () => onDeleteEvidence(ev.evidenceId)));
    }
    list.append(row);
  }
  return list;
}

/**
 * 纯函数只读投影：支持正交 `preview` 与 `atFloor`、分支截断及全局人工裁定隔离，绝不写库或污染热缓存。
 */
export function projectSecretsView(db, ctx = {}, person, opts = {}) {
  const preview = Boolean(opts.preview);
  const hasAtFloor = Number.isInteger(opts.atFloor) && opts.atFloor >= 0;
  const atFloor = hasAtFloor ? opts.atFloor : null;
  const includeGlobalManual = Boolean(opts.includeGlobalManual);
  const secrets = readSecrets(db);
  const branch = opts.branchId ?? activeBranchId(db);
  const bookId = opts.bookId ?? db?.bookId;
  const groupId = ctx.groupId ?? db?.settings?.groupId;
  const disabledMembers = resolveDisabledMembers(ctx, person, groupId);

  const filteredEvidences = {};
  const eventsBySecret = new Map();
  const globalManualIds = [];
  const excludedGlobalManualIds = [];

  for (const [evKey, ev] of Object.entries(secrets.evidences ?? {})) {
    if (!ev || ev.invalidated) continue;
    const item = secrets.items?.[ev.secretId];
    if (!item) continue;
    if (item.branchId && item.branchId !== branch) continue;
    if (bookId !== undefined && item.bookId && item.bookId !== bookId) continue;
    if (ev.branchId && ev.branchId !== branch) continue;

    const effFloor = Number.isInteger(ev.effectiveFloor) && ev.effectiveFloor >= 0 ? ev.effectiveFloor : null;
    if (atFloor !== null) {
      if (effFloor === null) {
        if (ev.manual === true && includeGlobalManual) {
          globalManualIds.push(ev.evidenceId ?? evKey);
        } else {
          if (ev.manual === true) excludedGlobalManualIds.push(ev.evidenceId ?? evKey);
          continue;
        }
      } else if (effFloor > atFloor) {
        continue;
      }
    } else if (effFloor === null && ev.manual === true) {
      globalManualIds.push(ev.evidenceId ?? evKey);
    }

    filteredEvidences[evKey] = ev;
    if (!valid(ev.entityId)) continue;
    if (!eventsBySecret.has(ev.secretId)) eventsBySecret.set(ev.secretId, []);
    eventsBySecret.get(ev.secretId).push(ev);
  }
  for (const [sid, list] of eventsBySecret.entries()) {
    eventsBySecret.set(sid, sortEvents(list));
  }

  const filteredDb = {
    ...db,
    secrets: {
      ...secrets,
      evidences: filteredEvidences,
    },
  };
  const access = evaluateSecretAccess(filteredDb, {
    viewerEntityId: person.id,
    channel: preview ? "ui_pov_preview" : "ui_author",
    groupId,
    groups: ctx.groups,
    characters: ctx.characters,
    disabledMembers,
    branchId: branch,
    bookId,
    atFloor: atFloor ?? Infinity,
  });

  const byId = new Map();
  for (const fact of access.allowed) {
    if (!byId.has(fact.secretId)) byId.set(fact.secretId, []);
    byId.get(fact.secretId).push(fact);
  }
  const rows = [];
  for (const [id, state] of Object.entries(access.statesBySecret)) {
    const facts = byId.get(id) ?? [];
    if (preview && !facts.length) continue;
    const item = secrets.items[id];
    // A mixed-access title can itself disclose a withheld sibling fact.
    const title = preview && facts.length !== item.facts?.length ? "" : clean(item.title);
    const text = facts.map(f => clean(f.text)).join(" · ");
    const evidence = (eventsBySecret.get(id) ?? []).filter(ev => !preview ||
      (ev.entityId === person.id && ev.factIds?.some(fid => facts.some(f => f.factId === fid))));
    rows.push({
      id,
      state: preview ? (facts.some(f => f.state === "known") ? "known" : "heard") : state,
      title: title || text || "待核实",
      text,
      evidence,
    });
  }
  return { rows, access, globalManualIds, excludedGlobalManualIds, atFloor, includeGlobalManual };
}

function subscribeResetEvents(ui, s, ctx, onReset) {
  const es = ctx?.eventSource;
  if (!es || typeof es.on !== "function") return () => {};
  const types = ctx.event_types ?? {};
  const eventNames = [...new Set([
    types.MESSAGE_SENT ?? "message_sent",
    types.MESSAGE_RECEIVED ?? "message_received",
    types.MESSAGE_DELETED ?? "message_deleted",
    types.CHAT_CHANGED ?? "chat_changed",
  ].filter(Boolean))];
  const handler = () => {
    if (sessions.get(ui) !== s) return;
    s.atFloor = null;
    s.includeGlobalManual = false;
    onReset();
  };
  for (const name of eventNames) es.on(name, handler);
  return () => {
    for (const name of eventNames) {
      if (typeof es.removeListener === "function") es.removeListener(name, handler);
      else if (typeof es.off === "function") es.off(name, handler);
    }
  };
}

export function disposeCharactersView(ui) {
  const s = sessions.get(ui);
  if (s?.unsubscribe) {
    try { s.unsubscribe(); } catch { /* ignore listener cleanup errors */ }
    s.unsubscribe = null;
  }
  sessions.delete(ui);
  ui.povPreviewEntityId = null;
}

export function renderCharactersView(ui, container) {
  const { j } = ui;
  const ctx = j.context();
  const db = j.db, stamp = scope(j);
  const branch = stamp[4];
  const maxFloor = Math.max(0, (stamp.at(-1) ?? 0) - 1);

  function collectRosterAndSecrets() {
    const secrets = readSecrets(db);
    const people = new Map();
    const registry = db.entityRegistry?.items ?? db.entityRegistry;
    for (const p of Array.isArray(registry) ? registry : []) {
      if (p?.kind && p.kind !== "person") continue;
      if (valid(p?.id)) people.set(clean(p.id), { id: clean(p.id), name: clean(p.name) || clean(p.id), avatarKey: p.avatarKey });
    }
    for (const ev of sortEvents(Object.values(secrets.evidences ?? {}).filter(Boolean))) {
      const item = secrets.items?.[ev.secretId];
      if (!item || ev.invalidated || !valid(ev.entityId) ||
          (item.branchId && item.branchId !== branch) ||
          (item.bookId && item.bookId !== db.bookId)) continue;
      if (ev.effectiveFloor !== null && (!Number.isInteger(ev.effectiveFloor) || ev.effectiveFloor < 0)) continue;
      const id = clean(ev.entityId);
      if (!people.has(id)) people.set(id, { id, name: id });
    }
    return { secrets, people };
  }

  let { secrets, people } = collectRosterAndSecrets();

  let s = sessions.get(ui);
  if (!s || stamp.slice(0, 5).some((v, i) => v !== s.stamp[i]) || !people.has(s.selectedEntityId)) {
    disposeCharactersView(ui);
    s = {
      stamp,
      pane: "list",
      searchQuery: "",
      listScrollTop: 0,
      selectedEntityId: people.keys().next().value,
      stateFilter: "",
      term: "",
      top: 0,
      expanded: new Set(),
      atFloor: null,
      includeGlobalManual: false,
      manualOpen: false,
      dismissedCandidates: new Set(),
      errorText: "",
      unsubscribe: null,
    };
    sessions.set(ui, s);
  } else if (s.stamp[5] !== stamp[5]) {
    s.stamp = stamp;
    s.atFloor = null;
    s.includeGlobalManual = false;
  }

  const fragment = document.createDocumentFragment();
  const floorWrap = E("div");
  const layout = E("div", null, "sj-char-layout");
  fragment.append(floorWrap, layout);
  const list = E("div", null, "sj-char-list");
  const detail = E("div", null, "sj-char-detail");
  layout.append(list, detail);

  let activeDraw = () => {};
  if (s.unsubscribe) {
    try { s.unsubscribe(); } catch { /* ignore */ }
  }
  s.unsubscribe = subscribeResetEvents(ui, s, ctx, () => {
    if (layout.isConnected) activeDraw();
  });

  function roster() {
    const q = s.searchQuery.trim().toLowerCase();
    list.replaceChildren(search("搜索人物", s.searchQuery, value => {
      s.searchQuery = value;
      s.listScrollTop = list.scrollTop = 0;
      for (const b of list.querySelectorAll("button")) b.hidden = !b.textContent.toLowerCase().includes(value.trim().toLowerCase());
    }));
    for (const p of people.values()) {
      const b = button(p.name, () => {
        s.listScrollTop = list.scrollTop;
        if (s.selectedEntityId !== p.id) {
          Object.assign(s, { selectedEntityId: p.id, stateFilter: "", term: "", top: 0, expanded: new Set(), manualOpen: false, errorText: "" });
        }
        s.pane = "detail";
        draw();
      }, s.selectedEntityId === p.id);
      b.hidden = !p.name.toLowerCase().includes(q);
      list.append(b);
    }
  }

  function renderFloorBar(person) {
    floorWrap.replaceChildren();
    if (!person) {
      floorWrap.hidden = true;
      return;
    }
    floorWrap.hidden = false;
    const bar = E("div", null, "sj-floor-bar");
    const label = E("span");
    const range = E("input");
    Object.assign(range, { type: "range", min: "0", max: String(maxFloor) });
    range.setAttribute("aria-label", "回看楼层");
    const minus = button("-", () => {
      const cur = s.atFloor ?? maxFloor;
      s.atFloor = Math.max(0, cur - 1);
      draw();
    });
    const plus = button("+", () => {
      const cur = s.atFloor ?? maxFloor;
      const next = Math.min(maxFloor, cur + 1);
      s.atFloor = next >= maxFloor ? null : next;
      draw();
    });
    const latest = button("回最新", () => {
      s.atFloor = null;
      s.includeGlobalManual = false;
      draw();
    });
    const x = s.atFloor;
    label.textContent = x == null ? "最新 #" + maxFloor : "回看 #" + x + "/#" + maxFloor;
    range.value = String(x ?? maxFloor);
    minus.disabled = (x ?? maxFloor) <= 0;
    plus.disabled = x == null || x >= maxFloor;
    latest.disabled = x == null;
    range.oninput = () => {
      const next = Number(range.value);
      s.atFloor = Number.isInteger(next) && next < maxFloor ? next : null;
      draw();
    };
    bar.append(label, range, minus, plus, latest);
    floorWrap.append(bar);

    if (s.atFloor !== null) {
      const optRow = E("div", null, "sj-inline-row");
      const lbl = E("label");
      const cb = E("input");
      cb.type = "checkbox";
      cb.checked = s.includeGlobalManual;
      cb.onchange = () => {
        s.includeGlobalManual = cb.checked;
        draw();
      };
      lbl.append(cb, " 含全局裁定");
      optRow.append(lbl);
      floorWrap.append(optRow);
    }
  }

  async function runTx(action) {
    try {
      s.errorText = "";
      const res = await action();
      if (res && res.ok === false) {
        s.errorText = res.message || res.reason || "操作失败";
      }
    } catch (err) {
      s.errorText = err?.message || "操作失败";
    }
    ({ secrets, people } = collectRosterAndSecrets());
    draw();
  }

  function renderManualForm(person, availableSecrets) {
    const form = E("div");
    const row1 = E("div", null, "sj-inline-row");
    const secretSel = E("select");
    secretSel.setAttribute("aria-label", "选择秘密");
    for (const item of availableSecrets) {
      const opt = E("option", clean(item.title) || item.secretId);
      opt.value = item.secretId;
      secretSel.append(opt);
    }
    const kindSel = E("select");
    kindSel.setAttribute("aria-label", "知情状态");
    for (const [k, v] of [["known", "已知"], ["heard", "听说"], ["unaware", "不知情"]]) {
      const opt = E("option", v);
      opt.value = k;
      kindSel.append(opt);
    }
    row1.append(secretSel, kindSel);

    const row2 = E("div", null, "sj-inline-row");
    const relayerSel = E("select");
    relayerSel.setAttribute("aria-label", "转述来源");
    const blankOpt = E("option", "无转述者");
    blankOpt.value = "";
    relayerSel.append(blankOpt);
    for (const p of people.values()) {
      if (p.id === person.id) continue;
      const opt = E("option", p.name);
      opt.value = p.id;
      relayerSel.append(opt);
    }
    const floorInput = E("input");
    floorInput.type = "number";
    floorInput.min = "0";
    floorInput.placeholder = "楼层(可选)";
    floorInput.setAttribute("aria-label", "生效楼层");
    relayerSel.hidden = kindSel.value !== "heard";
    kindSel.onchange = () => { relayerSel.hidden = kindSel.value !== "heard"; };
    row2.append(relayerSel, floorInput);

    const row3 = E("div", null, "sj-inline-row");
    row3.append(
      button("保存裁定", () => {
        const sid = secretSel.value;
        const item = secrets.items?.[sid];
        if (!item) return;
        const rawFloor = floorInput.value.trim();
        const effFloor = rawFloor === "" ? null : Number(rawFloor);
        const fids = (item.facts ?? []).map(f => f.factId).filter(Boolean);
        return runTx(async () => {
          const r = await recordManualJudgment(j, {
            secretId: sid,
            entityId: person.id,
            kind: kindSel.value,
            factIds: fids,
            effectiveFloor: effFloor,
            relayedBy: kindSel.value === "heard" ? (relayerSel.value || null) : null,
          });
          if (r.ok) s.manualOpen = false;
          return r;
        });
      }),
      button("取消", () => {
        s.manualOpen = false;
        draw();
      }),
    );
    form.append(row1, row2, row3);
    return form;
  }

  function draw() {
    const preview = !!ui.povPreviewEntityId;
    const readonly = ui.isReadonly();
    const canEdit = !readonly && !preview;
    const person = people.get(s.selectedEntityId);
    layout.dataset.pane = preview ? "detail" : s.pane;
    list.hidden = preview;
    if (preview) list.replaceChildren();
    else roster();
    renderFloorBar(person);
    detail.replaceChildren();
    if (!person) {
      list.append(E("p", "暂无人物", "sj-empty"));
      return;
    }

    const head = E("div", null, preview ? "sj-pov-bar" : "sj-bar");
    if (preview) {
      head.append(E("strong", "只读预览 · " + person.name), button("退出预览", () => {
        ui.povPreviewEntityId = null;
        Object.assign(s, s.before);
        delete s.before;
        draw();
      }));
    } else {
      const back = button("返回名册", () => {
        s.top = detail.scrollTop;
        layout.dataset.pane = s.pane = "list";
        list.scrollTop = s.listScrollTop;
      });
      back.dataset.back = "";
      head.append(back, E("strong", person.name), button("代入" + person.name, () => {
        s.before = { stateFilter: s.stateFilter, term: s.term, top: detail.scrollTop, expanded: s.expanded };
        ui.povPreviewEntityId = person.id;
        Object.assign(s, { stateFilter: "", term: "", top: 0, expanded: new Set(), manualOpen: false });
        draw();
      }));
      if (canEdit) {
        head.append(button("补充知情", () => {
          s.manualOpen = !s.manualOpen;
          draw();
        }, s.manualOpen));
        const undoBtn = button("撤销", () => runTx(() => undoLastSecretTx(j)));
        undoBtn.disabled = !canUndoSecretTx(j);
        head.append(undoBtn);
      }
    }

    const view = projectSecretsView(db, j.context(), person, {
      preview,
      atFloor: s.atFloor,
      includeGlobalManual: s.includeGlobalManual,
      branchId: branch,
    });
    const rows = view.rows;

    const filters = E("div"), results = E("div");
    function show() {
      const q = s.term.trim().toLowerCase();
      const found = rows.filter(r => (!s.stateFilter || r.state === s.stateFilter) &&
        (r.title + " " + r.text).toLowerCase().includes(q));
      results.replaceChildren();
      if (!found.length) results.append(E("p", q ? "无匹配秘密" : "暂无秘密", "sj-empty"));
      for (const r of found) {
        const d = E("details");
        d.open = s.expanded.has(r.id);
        d.ontoggle = () => {
          if (d.isConnected) d.open ? s.expanded.add(r.id) : s.expanded.delete(r.id);
        };
        d.append(E("summary", labels[r.state] + " · " + r.title));
        if (r.text && r.text !== r.title) d.append(E("p", r.text));
        if (r.evidence.length) {
          d.append(timeline(ui, stamp, r.evidence, people, {
            canEdit,
            onDeleteEvidence: eid => runTx(() => removeSecretEvidenceTx(j, eid)),
          }));
        }
        results.append(d);
      }
    }
    for (const [state, label] of Object.entries(labels)) {
      filters.append(button(label + " " + rows.filter(r => r.state === state).length, () => {
        s.stateFilter = s.stateFilter === state ? "" : state;
        s.top = 0;
        draw();
      }, s.stateFilter === state));
    }

    // Keep `filters` as detail > div:nth-child(2) to match stylesheet grid rule.
    detail.append(head, filters, search("搜索秘密", s.term, value => { s.term = value; show(); }));

    if (s.errorText) detail.append(E("p", s.errorText, "sj-error"));

    if (canEdit) {
      const extras = E("div");
      const activeSecrets = Object.values(secrets.items ?? {}).filter(item =>
        item && (!item.branchId || item.branchId === branch) && (!item.bookId || item.bookId === db.bookId));
      if (s.manualOpen && activeSecrets.length) {
        extras.append(renderManualForm(person, activeSecrets));
      }
      const candidates = extractSecretCandidatesZeroApi(db.records ?? [], db, [...people.values()])
        .filter(c => c.entityId === person.id && !s.dismissedCandidates.has(c.candidateId));
      if (candidates.length) {
        const candBox = E("details");
        candBox.append(E("summary", "待确认候选（" + candidates.length + "）"));
        for (const c of candidates) {
          const itemRow = E("div", null, "sj-inline-row");
          const desc = (c.effectiveFloor != null ? "#" + c.effectiveFloor + " · " : "") +
            c.secretTitle + " · " + (labels[c.kind] ?? labels.unverified);
          itemRow.append(E("span", desc));
          itemRow.append(
            button("确认采纳", () => runTx(() =>
              runSecretTransaction(j, (txDb, txCtx) => {
                const useManual = !c.sourceId || !c.contentFingerprint;
                const eid = "ev_cand_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
                const r = upsertSecretEvidence(txDb, {
                  evidenceId: eid,
                  secretId: c.secretId,
                  entityId: c.entityId,
                  kind: c.kind,
                  factIds: c.factIds,
                  effectiveFloor: c.effectiveFloor ?? undefined,
                  relayedBy: c.relayedBy,
                  sourceId: c.sourceId ?? undefined,
                  contentFingerprint: c.contentFingerprint ?? undefined,
                  manual: useManual,
                }, txCtx);
                if (r.ok && c.effectiveFloor === null) {
                  txDb.secrets.evidences[eid].effectiveFloor = null;
                  r.evidence.effectiveFloor = null;
                  r.undoFrame.after.effectiveFloor = null;
                }
                return r;
              }, { reason: "adopt_candidate" }),
            )),
            button("忽略", () => {
              s.dismissedCandidates.add(c.candidateId);
              draw();
            }),
          );
          candBox.append(itemRow);
        }
        extras.append(candBox);
      }
      if (extras.children.length) detail.append(extras);
    }

    detail.append(results);
    show();
    list.scrollTop = s.listScrollTop;
    detail.scrollTop = s.top;
  }

  activeDraw = draw;
  list.onscroll = () => { if (list.clientHeight) s.listScrollTop = list.scrollTop; };
  detail.onscroll = () => { if (detail.clientHeight) s.top = detail.scrollTop; };
  draw();
  container.replaceChildren(fragment);
  list.scrollTop = s.listScrollTop;
  detail.scrollTop = s.top;
}
