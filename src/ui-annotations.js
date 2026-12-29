import { E } from "./ui-dom.js";
import { activeBranchId, isTrueSystemMessage } from "./model-core.js";

const mounts = new WeakMap();
const batches = new WeakMap();

// All cards drawn in one synchronous render share a single verified lookup.
export function attachmentButton(ui, card, record) {
  const j = ui.j;
  if (ui.isReadonly() || !j.listAttachedSummaries || j.isPluginDisabled?.()) return;
  const {id:recordId, sourceId, branchId, contentVersion, revision} = record;
  const input = {recordId, sourceId, branchId, contentVersion, revision};
  const db = j.db, epoch = j.epoch;
  let batch = batches.get(j);
  if (!batch || batch.db !== db) {
    batch = {db, result:j.listAttachedSummaries({}).then(rows =>
      new Map(rows.map(a => [a.recordId, a])))};
    batches.set(j, batch);
    queueMicrotask(() => batches.delete(j));
  }
  let attached;
  const button = ui.button(card, "附到正文", async () => {
    if (j.db !== db || j.epoch !== epoch || ui.isReadonly() || j.isPluginDisabled?.()) return;
    button.disabled = true;
    try {
      if (attached) await j.detachSummary(attached.id);
      else await j.attachSummary(input);
      if (j.db !== db || j.epoch !== epoch) return;
      await mounts.get(j)?.refresh();
      if (j.db === db) ui.render();
    } finally {
      button.disabled = false;
    }
  });
  button.className = "sj-attachment-action";
  button.disabled = true;
  batch.result.then(byRecord => {
    attached = byRecord.get(recordId);
    button.textContent = attached ? "撤销附注" : "附到正文";
    button.disabled = false;
  }, () => { button.title = "附注状态读取失败"; });
}

export function unmountAnnotations(j) {
  mounts.get(j)?.dispose();
}

// B2c verifies hashes and uniqueness. Capture the inputs before that async
// read so an edit during verification cannot become the cached version.
function sourceId(m) {
  return m.extra?.storyJournalId ??
    m.swipe_info?.find(info => info?.extra?.storyJournalId)?.extra.storyJournalId;
}

function snapshot(j) {
  const db = j.db;
  const links = j.pendingAttachments?.db === db ? j.pendingAttachments.before : db.summaryAttachments ?? [];
  const records = new Map(db.records.map((r,i) => [r.id, i]));
  const messages = j.context().chat;
  const sources = new Map();
  if (links.length) messages.forEach((m, index) => {
    const explicit = sourceId(m);
    const id = explicit ?? j.src?.[index]?.id;
    if (!id) return;
    sources.set(id, sources.has(id) ? null : {
      index, message:m, raw:m.mes, swipe:m.swipe_id ?? 0, explicit,
    });
  });
  return {messages, length:messages.length, sources, records,
    links:new Map(links.map((a,i) => [a.id, i]))};
}

function cacheEntry(db, snapshot, row) {
  const recordIndex = snapshot.records.get(row.recordId);
  const record = db.records[recordIndex];
  if (!record) return;
  const ids = record.sourceIds?.length ? record.sourceIds : [record.sourceId];
  const sources = ids.map(id => snapshot.sources.get(id));
  if (sources.some(s => !s) || snapshot.sources.get(row.sourceId)?.index !== row.index) return;
  return {row, recordIndex, primary:record.sourceId, linkIndex:snapshot.links.get(row.id), sources, ids:[...ids]};
}

function unchanged(j, entry, messages) {
  const {row:a, recordIndex, linkIndex, sources, ids} = entry;
  const db = j.db;
  const links = j.pendingAttachments?.db === db ? j.pendingAttachments.before : db.summaryAttachments;
  const link = links?.[linkIndex], r = db.records[recordIndex];
  if (!link || link.id !== a.id || link.recordId !== a.recordId || link.sourceId !== a.sourceId ||
      link.branchId !== a.branchId || link.owner !== a.owner || link.bookId !== a.bookId ||
      link.revision !== a.revision || link.contentVersion !== a.contentVersion ||
      !r?.valid || r.retired || r.imported || r.id !== a.recordId || r.branchId !== a.branchId ||
      r.sourceId !== entry.primary ||
      r.revision !== a.revision || r.contentVersion !== a.contentVersion || r.text !== a.text) return false;
  const current = r.sourceIds?.length ? r.sourceIds : [r.sourceId];
  return current.length === ids.length && (!link.swipes || link.swipes.length === ids.length) &&
    sources.every((s,i) => {
      const m = messages[s.index];
      return current[i] === ids[i] && m === s.message && m.mes === s.raw &&
        sourceId(m) === s.explicit && (m.swipe_id ?? 0) === s.swipe &&
        a.swipes[i] === s.swipe && (!link.swipes || link.swipes[i] === s.swipe) &&
        (s.index !== a.index || !isTrueSystemMessage(m));
    });
}

const verifying = new WeakMap();

function annotations(floor, body) {
  return [...(floor.querySelectorAll?.("[data-sj-annotation]") ?? [])]
    .filter(n => !body.contains?.(n) && (!n.closest || n.closest(".mes") === floor));
}

export function reconcileAnnotationAction(floorEl, expectedText, expectedEntryId) {
  const body = floorEl?.querySelector(".mes_text");
  if (!body) return "noop";
  const notes = annotations(floorEl, body);
  if (!notes.length) return "insert";
  if (notes.length > 1 || ("nextSibling" in body && body.nextSibling !== notes[0]))
    return "repair_dedupe";
  const node = notes[0];
  return node.dataset.sjEntryId === expectedEntryId && node.textContent === expectedText
    ? "noop" : "update";
}

export async function mountAnnotations(j, chat = globalThis.document?.querySelector("#chat")) {
  const current = mounts.get(j);
  if (current?.chat === chat && current.valid()) return current.refresh();
  unmountAnnotations(j);
  if (!chat || !j.db || j.isPluginDisabled?.()) return;
  const {db, epoch, owner} = j;
  const branch = activeBranchId(db), book = db.bookId;
  const nodes = new Map(), byFloor = new Map(), affected = new Map(), dirty = new Set();
  let ownWrites = new WeakSet();
  let frame, running, again = false, messages, length;
  const valid = () => mounts.get(j) === controller && db === j.db && epoch === j.epoch &&
    owner === j.owner && owner === db.owner && book === db.bookId &&
    (!j.identity || j.identity() === owner) && branch === activeBranchId(db) && !j.isPluginDisabled?.();

  function remove(id) {
    const node = nodes.get(id);
    if (node) {
      ownWrites.add(node);
      node.remove();
    }
    nodes.delete(id);
  }
  function clear() {
    for (const id of nodes.keys()) remove(id);
  }
  function cancel() {
    if (frame != null) globalThis.cancelAnimationFrame?.(frame);
    frame = undefined;
    dirty.clear();
  }
  function paint(index) {
    const entries = byFloor.get(index);
    if (!entries) return;
    const floor = chat.querySelector('.mes[mesid="' + index + '"]');
    const body = floor?.querySelector(".mes_text");
    let anchor = body;
    if (body && body.closest(".mes") === floor && entries.length > 1) {
      const keep = new Set(entries.map(e => nodes.get(e.row.id)));
      for (const note of annotations(floor, body)) if (!keep.has(note)) {
        ownWrites.add(note);
        note.remove();
      }
    }
    for (const entry of entries) {
      const {row:a} = entry;
      if (!body || body.closest(".mes") !== floor) {
        remove(a.id);
        continue;
      }
      let node = nodes.get(a.id);
      const canJump = typeof j.onAnnotationJump === "function";
      const expectedText = canJump ? "定位摘要 " + a.text : a.text;
      if (entries.length === 1) {
        const action = reconcileAnnotationAction(floor, expectedText, a.recordId);
        if (action === "noop" && node && body.nextSibling === node && node.dataset.sjText === expectedText &&
            node.dataset.sjFloor === String(index)) continue;
        if (action !== "insert") for (const copy of annotations(floor, body)) if (copy !== node) {
          ownWrites.add(copy);
          copy.remove();
        }
      }
      if (node && (node.dataset.sjEntryId !== a.recordId || node.dataset.sjFloor !== String(a.index) ||
          node.dataset.sjText !== expectedText || ("textContent" in node && node.textContent !== expectedText))) {
        remove(a.id);
        node = undefined;
      }
      if (!node) {
        node = E("aside", undefined, "sj-body-annotation");
        node.dataset.sjAnnotation = a.id;
        node.dataset.sjEntryId = a.recordId;
        node.dataset.sjFloor = String(a.index);
        node.dataset.sjText = expectedText;
        node.setAttribute("aria-label", "今日说法附注");
        if (canJump) {
          const jump = E("button", "定位摘要", "sj-annotation-jump");
          jump.type = "button";
          jump.onclick = event => {
            event.stopPropagation();
            if (!valid() || nodes.get(a.id) !== node || messages !== j.context().chat ||
                !unchanged(j, entry, messages)) return;
            j.onAnnotationJump?.({recordId:a.recordId, floor:a.index});
          };
          node.append(jump, " ", a.text);
        } else node.textContent = a.text;
        nodes.set(a.id, node);
      }
      if (node.parentNode !== anchor.parentNode || ("nextSibling" in anchor && anchor.nextSibling !== node)) {
        ownWrites.add(node);
        anchor.after(node);
      }
      anchor = node;
    }
  }

  function install(rows, before) {
    byFloor.clear();
    affected.clear();
    messages = before.messages;
    length = before.length;
    const keep = new Set();
    for (const a of rows) {
      if (!Number.isInteger(a.index) || a.bookId !== book || a.owner !== owner ||
          a.branchId !== branch || keep.has(a.id)) continue;
      const entry = cacheEntry(db, before, a);
      if (!entry || !unchanged(j, entry, messages)) continue;
      keep.add(a.id);
      if (!byFloor.has(a.index)) byFloor.set(a.index, []);
      byFloor.get(a.index).push(entry);
      for (const s of entry.sources) {
        if (!affected.has(s.index)) affected.set(s.index, new Set());
        affected.get(s.index).add(a.index);
      }
    }
    for (const id of nodes.keys()) if (!keep.has(id)) remove(id);
    for (const index of byFloor.keys()) paint(index);
  }

  // One in-flight read per journal, even when the host replaces the mount.
  // DOM work is covered by install; only explicit invalidation needs a retry.
  async function verify(previous, task) {
    try {
      if (previous) await previous.catch(() => {});
      while (valid()) {
        again = false;
        const before = snapshot(j);
        const rows = await j.listAttachedSummaries({});
        if (!valid()) break;
        if (again || before.messages !== j.context().chat || before.length !== before.messages.length) continue;
        dirty.clear();
        install(rows, before);
        return;
      }
      dispose();
    } catch (error) {
      clear();
      byFloor.clear();
      affected.clear();
      messages = undefined;
      throw error;
    } finally {
      if (verifying.get(j) === task) verifying.delete(j);
      running = undefined;
    }
  }

  function refresh(invalidate = true) {
    cancel();
    if (invalidate) clear();
    if (!valid()) return dispose();
    if (running) {
      again = true;
      return running;
    }
    const previous = verifying.get(j);
    let resolve, reject;
    running = new Promise((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    const task = running;
    verifying.set(j, task);
    verify(previous, task).then(resolve, reject);
    return task;
  }

  function flush() {
    frame = undefined;
    if (!valid()) return dispose();
    if (running) return;
    if (!messages || messages !== j.context().chat || length !== messages.length) return refresh().catch(() => {});
    const targets = new Set();
    for (const index of dirty) {
      for (const target of affected.get(index) ?? []) targets.add(target);
    }
    dirty.clear();
    for (const index of targets) {
      if (byFloor.get(index).some(e => !unchanged(j, e, messages))) return refresh().catch(() => {});
      paint(index);
    }
  }

  const observer = globalThis.MutationObserver && new MutationObserver(changes => {
    if (!valid()) return dispose();
    const written = ownWrites;
    ownWrites = new WeakSet();
    let unknown = false;
    function collect(floor) {
      const id = floor?.getAttribute?.("mesid");
      if (/^\d+$/.test(id)) dirty.add(Number(id));
      else unknown = true;
    }
    function isIntactOwnAdded(node, target) {
      return node?.dataset?.sjAnnotation != null &&
        nodes.get(node.dataset.sjAnnotation) === node &&
        node.parentNode != null &&
        (written.has(node) || !target?.closest?.(".mes") || node.parentNode === target);
    }
    function isOwnRemoved(node) {
      return written.has(node);
    }
    for (const change of changes) {
      const target = change.target;
      if (target?.dataset?.sjAnnotation != null ||
          target?.closest?.("[data-sj-annotation]")?.dataset?.sjAnnotation != null) continue;
      const added = [...change.addedNodes];
      const removed = [...change.removedNodes];
      if ((added.length || removed.length) &&
          added.every(n => isIntactOwnAdded(n, target)) &&
          removed.every(isOwnRemoved)) continue;
      const floor = target?.closest?.(".mes");
      if (floor && (target.closest(".mes_text") || target.querySelector?.(".mes_text")?.parentNode === target))
        collect(floor);
      for (const node of removed) {
        if (node.dataset?.sjAnnotation != null) {
          if (!written.has(node) && nodes.get(node.dataset.sjAnnotation) === node) {
            const index = Number(node.dataset.sjFloor);
            if (byFloor.has(index)) dirty.add(index);
            if (floor) collect(floor);
          }
          continue;
        }
        if (node.matches?.(".mes")) collect(node);
        else if (node.matches?.(".mes_text")) collect(node.closest?.(".mes") ?? change.target?.closest?.(".mes"));
        else {
          for (const floor of node.querySelectorAll?.(".mes") ?? []) collect(floor);
          if (node.querySelector?.(".mes_text") && change.target?.closest?.(".mes"))
            collect(change.target.closest(".mes"));
        }
      }
      for (const node of added) {
        if (node.dataset?.sjAnnotation != null) {
          if (isIntactOwnAdded(node, target)) continue;
          const index = Number(node.dataset.sjFloor);
          if (byFloor.has(index)) dirty.add(index);
          if (floor) collect(floor);
          continue;
        }
        if (node.matches?.(".mes")) collect(node);
        else if (node.matches?.(".mes_text")) collect(node.closest?.(".mes") ?? change.target?.closest?.(".mes"));
        else {
          for (const floor of node.querySelectorAll?.(".mes") ?? []) collect(floor);
          if (node.querySelector?.(".mes_text") && change.target?.closest?.(".mes"))
            collect(change.target.closest(".mes"));
        }
      }
    }
    if (unknown) {
      refresh(false)?.catch(() => {});
      return;
    }
    if (!dirty.size || frame != null) return;
    if (globalThis.requestAnimationFrame) frame = requestAnimationFrame(flush);
    else {
      frame = -1;
      queueMicrotask(() => { if (frame === -1) flush(); });
    }
  });
  function dispose() {
    if (mounts.get(j) !== controller) return;
    cancel();
    observer?.disconnect();
    clear();
    byFloor.clear();
    affected.clear();
    messages = undefined;
    mounts.delete(j);
  }
  const controller = {chat, valid, refresh, dispose};
  mounts.set(j, controller);
  observer?.observe(chat, {childList:true, subtree:true});
  await refresh();
}


// Summary edits and deletions invalidate the old revision even without a
// native chat event. Revalidate only if C has mounted this journal.
export function refreshAnnotations(j) {
  return mounts.get(j)?.refresh();
}

export const remountAnnotations = mountAnnotations;
export const clearAnnotations = unmountAnnotations;
