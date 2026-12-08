import { E } from "./ui-dom.js";

export function renderShelf(ui, parent) {
  const bar = E("div", undefined, "sj-shelf-bar");
  const query = ui.field(bar, "查找存档", ui.shelfQuery ?? "");
  query.placeholder = "输入角色名或存档名称";
  query.oninput = () => {
    ui.shelfQuery = query.value;
    filterCards();
  };
  ui.button(bar, "刷新书架", () => ui.refreshShelf());
  if (ui.liveJournal.hasActiveChat()) {
    const enter = ui.button(bar, "进入当前存档", () => ui.openCurrent());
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
    card.setAttribute("aria-label", `翻开 ${book.title}（${book.statusLabel}）`);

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
    badges.append(
      E(
        "em",
        book.statusLabel || "待整理",
        "sj-badge " + (book.organized ? "sj-badge-done" : "sj-badge-pending"),
      ),
    );
    cover.append(badges);

    const meta =
      book.kind === "group"
        ? "群组存档"
        : book.characterName || "聊天存档";
    card.append(
      cover,
      E("strong", book.title),
      E("small", book.recordCount ? `${meta} · ${book.recordCount} 条记忆` : meta),
    );
    card.onclick = () => ui.run(() => ui.openBook(book));
    list.append(card);
    cards.push(card);
  }

  const emptyNote = E(
    "p",
    ui.books.length
      ? "没有匹配条件的存档。"
      : "暂未读取到酒馆存档，可点击「刷新书架」重试。",
    "sj-empty",
  );
  parent.append(emptyNote);

  const filterCards = () => {
    const term = String(ui.shelfQuery ?? "").trim().toLowerCase();
    let visible = 0;
    for (const card of cards) {
      const match = !term || card.dataset.search.includes(term);
      card.hidden = !match;
      if (match) visible++;
    }
    emptyNote.hidden = ui.loadingShelf || visible > 0;
  };
  filterCards();
}
