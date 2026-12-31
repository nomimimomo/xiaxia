import { E } from "./ui-dom.js";
import { bindShelfListing, createLibraryReader, fetchBookRows, shelfConcurrency } from "./library.js";
import { chatIdentity } from "./host-bridge.js";
import { bookmarkSnapshot, makeBookmarkScopeKey, resolveBookmarkFloor, saveReadingBookmark } from "./shelf-bookmarks.js";

const shelves = new WeakMap();

export function cancelShelf(ui) {
  shelves.get(ui)?.controller?.abort();
  shelves.get(ui)?.reading?.abort();
}

function startShelf(ui, parent) {
  let state = shelves.get(ui);
  if (!state) {
    state = {
      reader: createLibraryReader({
        concurrency: shelfConcurrency(),
        fetchChat: (book, signal) => fetchBookRows(ui.liveJournal.context(), book, { signal }),
      }),
    };
    shelves.set(ui, state);
  }
  cancelShelf(ui);
  const controller = state.controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  const ctx = ui.liveJournal.context();
  const bus = ctx.eventSource, changed = ctx.eventTypes?.CHAT_CHANGED;
  const remove = bus?.off ?? bus?.removeListener;
  if (changed && bus?.on && remove) {
    bus.on(changed, cancel);
    signal.addEventListener("abort", () => remove.call(bus, changed, cancel), { once: true });
  }
  if (typeof ui.releasePanel !== "function") {
    if (ui.root?.addEventListener) {
      ui.root.addEventListener("close", cancel, { once: true });
      if (ui.root.removeEventListener) {
        signal.addEventListener("abort", () => ui.root.removeEventListener("close", cancel), { once: true });
      }
    }
    if (ui.root && typeof MutationObserver === "function") {
      const observer = new MutationObserver(() => {
        if (!ui.root.open || !ui.root.contains(parent)) cancel();
      });
      observer.observe(ui.root, { childList: true, attributes: true, attributeFilter: ["open"] });
      signal.addEventListener("abort", () => observer.disconnect(), { once: true });
    }
  }
  if (ui.loadingShelf) {
    bindShelfListing(ctx, signal, ui.books);
    // Legacy standalone listing clients request cancellable overview enrichment.
    // JournalUI owns its panel lifecycle and always uses listing metadata alone.
    state.enrich = typeof ui.releasePanel !== "function" && !ui.view;
  }
  return { reader: state.enrich ? state.reader : null, signal, cancel };
}

async function enterBook(ui, book, key, bookmark) {
  const generation = ui.panelGeneration;
  if (book) await ui.openBook(book);
  else await ui.openCurrent();
  if (!key || generation !== ui.panelGeneration) return;
  const journal = ui.j ?? ui.liveJournal;
  const ctx = journal.context();
  if (makeBookmarkScopeKey(ctx) !== key) return;
  const chat = ctx.chat;
  let floor = resolveBookmarkFloor(chat, bookmark);
  while (floor >= 0 && chat[floor]?.is_system && chat[floor].extra?.storyJournalHidden !== true) floor--;
  if (floor < 0) return;
  const remember = savedFloor => {
    const message = journal.context().chat?.[savedFloor];
    if (!message || (message.is_system && message.extra?.storyJournalHidden !== true)) return;
    saveReadingBookmark(key, { savedFloor, sourceId: message.extra?.storyJournalId });
  };
  remember(floor);
  if (!ui.root?.querySelector || typeof requestAnimationFrame !== "function") return;
  const state = shelves.get(ui);
  state.reading?.abort();
  const controller = state.reading = new AbortController();
  const { signal } = controller;
  const valid = () => !signal.aborted && generation === ui.panelGeneration &&
    ui.view === "memories" && ui.j === journal && makeBookmarkScopeKey(journal.context()) === key;
  // JournalUI.run renders again after openBook. Wait for its final reading window.
  requestAnimationFrame(() => {
    if (!valid()) return;
    const records = new Map((journal.db?.records ?? []).map(r => [String(r.id), r]));
    const cards = () => ui.root.querySelectorAll("main .sj-reading-window [data-sj-record-id]");
    const record = card => records.get(card.dataset.sjRecordId);
    if (bookmark) {
      const target = Array.from(cards()).find(card => {
        const r = record(card);
        return r?.index === floor || (r?.floorRange?.[0] <= floor && r.floorRange[1] >= floor);
      });
      target?.scrollIntoView({ block: "center" });
    }
    let timer;
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    ui.root.addEventListener("close", () => controller.abort(), { once: true, signal });
    ui.root.addEventListener("scroll", event => {
      if (!valid() || !event.target.matches?.("main,.sj-scroll")) return;
      clearTimeout(timer);
      const panel = event.target;
      timer = setTimeout(() => {
        if (!valid() || !panel.isConnected) return;
        const bounds = panel.getBoundingClientRect();
        for (const card of cards()) {
          const r = record(card);
          if (!Number.isInteger(r?.index)) continue;
          const rect = card.getBoundingClientRect();
          if (rect.bottom > bounds.top && rect.top < bounds.bottom) {
            remember(r.index);
            break;
          }
        }
      }, 160);
    }, { capture: true, signal });
  });
}

export function renderShelf(ui, parent) {
  const { reader, signal, cancel } = startShelf(ui, parent);
  const bookmarks = bookmarkSnapshot();
  const bar = E("div", undefined, "sj-shelf-bar");
  const query = ui.field(bar, "查找存档", ui.shelfQuery ?? "");
  query.placeholder = "输入角色名或存档名称";
  query.oninput = () => {
    ui.shelfQuery = query.value;
    filterCards();
  };
  ui.button(bar, "刷新书架", () => ui.refreshShelf()).disabled = ui.loadingShelf;
  if (ui.liveJournal.hasActiveChat()) {
    const key = makeBookmarkScopeKey(ui.liveJournal.context());
    const mark = bookmarks.get(key);
    const enter = ui.button(bar, "进入当前存档" + (mark ? ` · 续读 #${mark.savedFloor}` : ""), () => {
      cancel();
      return enterBook(ui, null, key, mark);
    });
    enter.className = "sj-btn-accent";
  }
  parent.append(bar);

  if (ui.loadingShelf) {
    parent.append(E("p", "正在读取酒馆存档…", "sj-empty"));
  }

  const list = E("div", undefined, "sj-shelf");
  parent.append(list);

  const cards = [];
  for (const book of ui.books) {
    const card = E("button", undefined, "sj-book-card");
    card.type = "button";
    card.dataset.search = [book.title, book.characterName, book.statusLabel]
      .join(" ")
      .toLowerCase();
    const key = makeBookmarkScopeKey(book);
    const mark = bookmarks.get(key);
    const resume = mark ? `续读 #${mark.savedFloor}` : "";
    const label = () => card.setAttribute("aria-label", `翻开 ${book.title}（${book.statusLabel}）${resume}`);
    label();

    const cover = E("div", undefined, "sj-cover");
    if (book.avatar) {
      const img = E("img");
      img.src =
        book.kind === "group" && /^https?:|^\/|^data:/.test(book.avatar)
          ? book.avatar
          : "/characters/" + encodeURIComponent(book.avatar);
      img.alt = "";
      img.loading = "lazy";
      img.onerror = () => img.remove();
      cover.append(img);
    }
    cover.append(E("span", book.characterName || "剧情存档"));

    const badges = E("div", undefined, "sj-cover-badges");
    if (book.isCurrent) badges.append(E("em", "当前", "sj-badge sj-badge-current"));
    const badge = E(
      "em",
      book.statusLabel || "待整理",
      "sj-badge " + (book.organized ? "sj-badge-done" : "sj-badge-pending"),
    );
    badges.append(badge);
    cover.append(badges);

    const meta =
      book.kind === "group"
        ? "群组存档"
        : book.characterName || "聊天存档";
    const count = E("small", book.recordCount ? `${meta} · ${book.recordCount} 条记忆` : meta);
    card.append(cover, E("strong", book.title), count);
    if (mark) card.append(E("small", resume, "sj-badge sj-badge-current"));
    card.onclick = () => { cancel(); return ui.run(() => enterBook(ui, book, key, mark)); };
    list.append(card);
    cards.push({ card, book, badge, count, meta, label });
  }

  const emptyNote = E(
    "p",
    ui.books.length
      ? "没有匹配条件的存档。"
      : "暂无存档",
    "sj-empty",
  );
  parent.append(emptyNote);

  let search;
  signal.addEventListener("abort", () => search?.abort(), { once: true });
  const filterCards = () => {
    search?.abort();
    if (signal.aborted) return;
    search = new AbortController();
    const request = search.signal;
    const owner = chatIdentity(ui.liveJournal.context());
    const term = String(ui.shelfQuery ?? "").trim().toLowerCase();
    let visible = 0;
    for (const { card, book, badge, count, meta, label } of cards) {
      const match = !term || card.dataset.search.includes(term);
      card.hidden = !match;
      if (match) visible++;
      const statusSearch = "已整理".includes(term) || "待整理".includes(term);
      if (!reader || (!match && !statusSearch) || ui.loadingShelf || book.hasOverview || book.isCurrent) continue;
      reader.read(book, { signal: request }).then(status => {
        if (request.aborted) return;
        if (owner !== chatIdentity(ui.liveJournal.context())) return cancel();
        Object.assign(book, status, { hasOverview: true,
          statusLabel: status.organized ? "已整理" : "待整理" });
        badge.textContent = book.statusLabel;
        badge.className = "sj-badge " + (book.organized ? "sj-badge-done" : "sj-badge-pending");
        count.textContent = book.recordCount ? `${meta} · ${book.recordCount} 条记忆` : meta;
        card.dataset.search = [book.title, book.characterName, book.statusLabel].join(" ").toLowerCase();
        label();
        const matches = card.dataset.search.includes(term);
        if (matches !== match) {
          card.hidden = !matches;
          visible += matches ? 1 : -1;
          emptyNote.hidden = visible > 0;
        }
      }, () => { /* Leave the listing usable on cancellation or a single unreadable file. */ });
    }
    emptyNote.hidden = ui.loadingShelf || visible > 0;
  };
  filterCards();
}
