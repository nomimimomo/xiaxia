import {sourceDates} from "./new-date.js";
import { datesOn, holidaysOn } from "./important-dates.js";
const el = (tag, text) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  return n;
};
export function calendar(ui, parent) {
  const records = ui.j.db.records.filter((r) => r.valid);
  const dated = records.filter((r) => /^\d{4}-\d{2}/.test(r.date.value));
  const rawLatest=sourceDates(ui.j.db,ui.j.src).filter(x=>x.date.value.length>=7&&!x.date.conflict&&!x.date.anchorInvalid).at(-1)?.date.value.slice(0,7)??"";
  const latest =
    dated
      .slice()
      .sort((a, b) => b.index - a.index)[0]
      ?.date.value.slice(0, 7) || rawLatest;
  if (ui.calendarMonth === undefined || !ui.calendarMonth) ui.calendarMonth = latest;
  const box = el("section");
  box.className = "sj-calendar";
  box.dataset.collapsed = String(!!ui.calendarCollapsed);
  box.append(el("small", "翻到故事发生的那一天"));
  const bar = el("div");
  bar.className = "sj-calendar-bar";
  const move = (delta) => {
    if (!ui.calendarMonth) return;
    const [y, m] = ui.calendarMonth.split("-").map(Number),
      d = new Date(Date.UTC(y, m - 1 + delta, 1));
    ui.calendarMonth =
      String(d.getUTCFullYear()).padStart(4, "0") +
      "-" +
      String(d.getUTCMonth() + 1).padStart(2, "0");
    ui.calendarDay = "";
    ui.calendarCollapsed = false;
    ui.calendarFilter = ui.calendarMonth;
  };
  ui.button(bar, "‹ 上个月", () => move(-1));
  bar.append(
    el(
      "strong",
      ui.calendarMonth
        ? ui.calendarMonth.replace("-", " 年 ") + " 月"
        : "剧情日期待识别",
    ),
  );
  ui.button(bar, "下个月 ›", () => move(1));
  box.append(bar);
  const toggle = ui.button(
    box,
    ui.calendarCollapsed ? "展开月历" : "收起月历",
    () => {
      ui.calendarCollapsed = !ui.calendarCollapsed;
      ui.render();
    },
  );
  toggle.className = "sj-calendar-toggle";
  toggle.setAttribute("aria-expanded", String(!ui.calendarCollapsed));
  const jump = el("input");
  jump.type = "month";
  jump.value = ui.calendarMonth;
  jump.setAttribute("aria-label", "跳到剧情月份");
  jump.onchange = () => {
    ui.calendarMonth = jump.value;
    ui.calendarDay = "";
    ui.calendarFilter = jump.value;
    ui.render();
  };
  box.append(jump);
  if (ui.calendarMonth) {
    const [y, m] = ui.calendarMonth.split("-").map(Number),
      days = new Date(Date.UTC(y, m, 0)).getUTCDate(),
      offset = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
    const grid = el("div");
    grid.className = "sj-calendar-grid";
    for (const day of ["一", "二", "三", "四", "五", "六", "日"])
      grid.append(el("small", day));
    for (let i = 0; i < offset; i++) grid.append(el("span"));
    for (let day = 1; day <= days; day++) {
      const date = ui.calendarMonth + "-" + String(day).padStart(2, "0");
      const n = records.filter((r) => r.date.value === date).length;
      const b = ui.button(grid, String(day), () => {
        ui.calendarCollapsed = true;
        ui.calendarDay = date;
        ui.calendarFilter = date;
      });
      b.setAttribute(
        "aria-label",
        date + (n ? "，" + n + " 条剧情" : "，没有精确日期记录"),
      );
      if (ui.calendarDay === date) b.classList.add("sj-selected");
      if (n) b.classList.add("sj-has-story");
      const names = [
        ...datesOn(ui.j.db, date).map((a) => a.name),
        ...holidaysOn(date),
      ];
      if (names.length) {
        b.append(el("small", names.join(" / ")));
        b.title = names.join("、");
        b.setAttribute(
          "aria-label",
          b.getAttribute("aria-label") + "，" + names.join("、"),
        );
        b.classList.add("sj-important-day");
      }
    }
    box.append(grid);
  }
  const buttons = el("div");
  buttons.className = "sj-calendar-shortcuts";
  ui.button(buttons, "整月剧情", () => {
    ui.calendarDay = "";
    ui.calendarFilter = ui.calendarMonth;
  });
  ui.button(buttons, "最近剧情", () => {
    ui.calendarMonth = latest;
    ui.calendarDay = "";
    ui.calendarFilter = latest;
  });
  ui.button(buttons, "未归档摘要", () => {
    ui.calendarFilter = "";
    ui.calendarDay = "";
  });
  ui.button(buttons, "日期未确定", () => {
    ui.calendarFilter = "unknown";
    ui.calendarDay = "";
  });
  box.append(buttons);
  box.append(
    el(
      "small",
      "圆点表示有精确日期的剧情。月份或季节记录保留实际精度，不填入某一天。",
    ),
  );
  parent.append(box);
}
export function calendarMatch(ui, r) {
  if (ui.query) return true;
  if (ui.calendarFilter === "unknown")
    return !/^\d{4}-\d{2}/.test(r.date.value);
  return !ui.calendarFilter || r.date.value.startsWith(ui.calendarFilter);
}
