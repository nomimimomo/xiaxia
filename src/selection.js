import { bindLongPress } from "./ui-gestures.js";
import { inlineConfirmButton } from "./ui-dom.js";

export class FloorSelection {
  constructor(ui) {
    this.ui = ui;
    this.selected = new Set();
    this.epoch = ui.j.epoch;
  }
  toggle(id) {
    if (this.epoch !== this.ui.j.epoch) {
      this.selected.clear();
      this.epoch = this.ui.j.epoch;
    }
    this.selected.has(id) ? this.selected.delete(id) : this.selected.add(id);
    this.paint();
  }
  attach(node, id) {
    node.dataset.sourceId = id;
    bindLongPress(node, () => {
      this.toggle(id);
    });
    node.addEventListener(
      "click",
      (e) => {
        if (
          !this.selected.size ||
          e.target.closest("button,input,select,textarea,summary,a")
        )
          return;
        e.stopImmediatePropagation();
        this.toggle(id);
      },
      true,
    );
  }
  paint() {
    const root = this.ui.root;
    root
      .querySelectorAll("[data-source-id]")
      .forEach((n) =>
        n.classList.toggle("sj-selected-floor", this.selected.has(n.dataset.sourceId)),
      );
    this.bar?.remove();
    if (!this.selected.size) return;
    const bar = document.createElement("aside");
    bar.className = "sj-selection-bar";
    bar.append(document.createTextNode(`已选 ${this.selected.size} 项`));
    this.bar = bar;
    root.append(bar);
    inlineConfirmButton(
      this.ui,
      bar,
      "删除已选摘要",
      `确认删除 ${this.selected.size} 项摘要？`,
      async () => {
        const ids = [...this.selected];
        await this.ui.j.deleteRecordsBySources(ids);
        this.selected.clear();
        this.paint();
      },
      {
        title: "仅删除插件侧已保存摘要并将对应回合恢复为待整理，绝不触碰酒馆原始聊天楼层",
      },
    );
    this.ui.button(bar, "排除所选楼层", () => this.apply(true));
    this.ui.button(bar, "恢复参与整理", () => this.apply(false));
    this.ui.button(bar, "取消选择", () => {
      this.selected.clear();
      this.paint();
    });
  }
  async apply(exclude) {
    const ids = [...this.selected];
    await this.ui.j.change(
      (db) => {
        const set = new Set(db.settings.excludedSourceIds ?? []);
        for (const id of ids) exclude ? set.add(id) : set.delete(id);
        db.settings.excludedSourceIds = [...set];
      },
      exclude ? "排除所选剧情来源" : "恢复所选剧情来源",
    );
    this.selected.clear();
    this.ui.render();
  }
  picker(parent) {
    const box = document.createElement("section");
    box.className = "sj-source-picker";
    const title = document.createElement("h3");
    title.textContent = "选择参与整理的楼层";
    box.append(title);
    const excluded = new Set(this.ui.j.db.settings.excludedSourceIds ?? []),
      chosen = new Set();
    for (const s of this.ui.j.src) {
      const row = document.createElement("label");
      row.className = "sj-check-row";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.setAttribute("aria-label", "选择第 " + s.index + " 楼");
      input.onchange = () =>
        input.checked ? chosen.add(s.id) : chosen.delete(s.id);
      row.append(
        input,
        document.createTextNode(
          `第 ${s.index} 楼${excluded.has(s.id) ? " · 已排除" : ""} · ${s.raw.replace(/<[^>]+>/g, " ").slice(0, 90)}`,
        ),
      );
      box.append(row);
    }
    const apply = async (value) => {
      this.selected = chosen;
      await this.apply(value);
    };
    this.ui.button(box, "排除所选楼层", () => apply(true));
    this.ui.button(box, "恢复参与整理", () => apply(false));
    this.ui.button(box, "关闭选择", () => box.remove());
    parent.append(box);
  }
}
