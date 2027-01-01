import { E } from "./ui-dom.js";
import { bindShelfListing, createLibraryReader, fetchBookRows, shelfConcurrency } from "./library.js";
import { chatIdentity } from "./host-bridge.js";
import { bookmarkSnapshot, makeBookmarkScopeKey, resolveBookmarkFloor, saveReadingBookmark } from "./shelf-bookmarks.js";
import { resumeRatio } from "./reading-anchor.js";
import { resolveNearestVisible } from "./jump-router.js";

const shelves = new WeakMap();

export function cancelShelf(ui) {
  shelves.get(ui)?.controller?.abort();
  delete ui.pendingReadingJump;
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
  if (!bookmark) return;
  const target = resolveBookmarkFloor(chat, bookmark);
  const hit = resolveNearestVisible(chat, target);
  const sourceId = chat?.[target]?.extra?.storyJournalId ?? chat?.[target]?.sourceId;
  // JournalUI.run will render again when the view changes. Resolve only after
  // the selected book has opened, never while listing or searching the shelf.
  ui.pendingReadingJump = {
    journal, key, epoch: journal.epoch, savedFloor: target, sourceId: bookmark.sourceId,
    scrollRatio: resumeRatio(key, bookmark),
    missing: bookmark.sourceId ? sourceId !== bookmark.sourceId : target !== bookmark.savedFloor,
  };
  if (hit.status === "visible") {
    const msg = chat[hit.floor];
    saveReadingBookmark(key, { savedFloor: hit.floor, sourceId: msg.extra?.storyJournalId ?? msg.sourceId });
  }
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
