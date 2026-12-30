import { E } from "./ui-dom.js";
import { activeBranchId } from "./model-core.js";
import { cleanPlaceholder } from "./epistemic.js";
import { evaluateSecretAccess, readSecrets } from "./secrets.js";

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

function timeline(ui, stamp, events, people) {
  const list = E("ol", null, "sj-ev-timeline");
  const name = id => people.get(id)?.name || clean(id);
  for (const ev of events) {
    const floor = ev.effectiveFloor;
    const from = valid(ev.relayedBy) ? name(ev.relayedBy) : "";
    const path = (from ? from + " → " : "") + name(ev.entityId);
    const row = E("li", "#" + floor + " · " + path + " · " + (labels[ev.kind] ?? labels.unverified));
    row.append(button("回看 #" + floor, () => inspect(ui, stamp, floor)));
    list.append(row);
  }
  return list;
}

function collect(db, ctx, person, preview, secrets, events) {
  const groupId = ctx.groupId ?? db.settings?.groupId;
  const group = ctx.groups?.find?.(g => groupId != null && String(g.id) === String(groupId));
  const disabledMembers = [...(group?.disabled_members ?? []), ...(ctx.disabledMembers ?? [])];
  // Registry IDs may include a char: prefix which the host avatar list omits.
  const key = x => String(x?.avatar ?? x ?? "").split(/[\\/]/).pop().normalize("NFKC").toLowerCase();
  const avatar = key(person.avatarKey || person.id.replace(/^char:/, ""));
  const muted = disabledMembers.map(key);
  if (muted.includes(avatar) || muted.some(m => m.replace(/\.[^.]+$/, "") === key(person.name)) ||
      ctx.characters?.some?.(c => key(c.name) === key(person.name) && muted.includes(key(c)))) {
    disabledMembers.push(person.id);
  }
  const access = evaluateSecretAccess(db, {
    viewerEntityId: person.id, channel: preview ? "ui_pov_preview" : "ui_author",
    groupId, groups: ctx.groups, characters: ctx.characters, disabledMembers,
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
    const evidence = (events.get(id) ?? []).filter(ev => !preview ||
      (ev.entityId === person.id && ev.factIds?.some(fid => facts.some(f => f.factId === fid))));
    rows.push({ id, state: preview ? (facts.some(f => f.state === "known") ? "known" : "heard") : state,
      title: title || text || "待核实", text, evidence });
  }
  return rows;
}

export function disposeCharactersView(ui) {
  sessions.delete(ui);
  ui.povPreviewEntityId = null;
}

export function renderCharactersView(ui, container) {
  const { j } = ui;
  const db = j.db, stamp = scope(j);
  const secrets = readSecrets(db);
  const people = new Map(), events = new Map();
  const registry = db.entityRegistry?.items ?? db.entityRegistry;
  for (const p of Array.isArray(registry) ? registry : []) {
    if (p?.kind && p.kind !== "person") continue;
    if (valid(p?.id)) people.set(clean(p.id), { id: clean(p.id), name: clean(p.name) || clean(p.id), avatarKey: p.avatarKey });
  }
  for (const ev of Object.values(secrets.evidences).filter(Boolean).sort((a,b) => a.effectiveFloor - b.effectiveFloor)) {
    const item = secrets.items[ev.secretId];
    if (!item || ev.invalidated || !valid(ev.entityId) || !Number.isInteger(ev.effectiveFloor) ||
        ev.effectiveFloor < 0 || (item.branchId && item.branchId !== stamp[4]) ||
        (item.bookId && item.bookId !== db.bookId)) continue;
    const id = clean(ev.entityId);
    if (!people.has(id)) people.set(id, { id, name: id });
    if (!events.has(ev.secretId)) events.set(ev.secretId, []);
    events.get(ev.secretId).push(ev);
  }

  let s = sessions.get(ui);
  if (!s || stamp.slice(0,5).some((v,i) => v !== s.stamp[i]) || !people.has(s.selectedEntityId)) {
    disposeCharactersView(ui);
    s = { stamp, pane: "list", searchQuery: "", listScrollTop: 0, selectedEntityId: people.keys().next().value,
      stateFilter: "", term: "", top: 0, expanded: new Set() };
    sessions.set(ui, s);
  }
  const fragment = document.createDocumentFragment();
  const layout = E("div", null, "sj-char-layout");
  fragment.append(layout);
  const list = E("div", null, "sj-char-list");
  const detail = E("div", null, "sj-char-detail");
  layout.append(list, detail);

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
          Object.assign(s, { selectedEntityId: p.id, stateFilter: "", term: "", top: 0, expanded: new Set() });
        }
        s.pane = "detail";
        draw();
      }, s.selectedEntityId === p.id);
      b.hidden = !p.name.toLowerCase().includes(q);
      list.append(b);
    }
  }

  function draw() {
    const preview = !!ui.povPreviewEntityId;
    const person = people.get(s.selectedEntityId);
    layout.dataset.pane = preview ? "detail" : s.pane;
    list.hidden = preview;
    if (preview) list.replaceChildren();
    else roster();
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
        Object.assign(s, { stateFilter: "", term: "", top: 0, expanded: new Set() });
        draw();
      }));
    }
    const rows = collect(db, j.context(), person, preview, secrets, events);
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
        if (r.evidence.length) d.append(timeline(ui, stamp, r.evidence, people));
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
    detail.append(head, filters, search("搜索秘密", s.term, value => { s.term = value; show(); }), results);
    show();
    list.scrollTop = s.listScrollTop;
    detail.scrollTop = s.top;
  }
  list.onscroll = () => { if (list.clientHeight) s.listScrollTop = list.scrollTop; };
  detail.onscroll = () => { if (detail.clientHeight) s.top = detail.scrollTop; };
  draw();
  container.replaceChildren(fragment);
  list.scrollTop = s.listScrollTop;
  detail.scrollTop = s.top;
}
