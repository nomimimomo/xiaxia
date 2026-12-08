import { datesOn, holidaysOn } from "./important-dates.js";
import { E } from "./ui-dom.js";

function profileBirthdaysOn(profiles, isoDate) {
  const md = isoDate.slice(5);
  const names = [];
  for (const p of profiles ?? []) {
    if (!p?.name || !p?.birthday) continue;
    const pmd = p.birthday.length === 10 ? p.birthday.slice(5) : p.birthday;
    if (pmd === md) names.push(`${p.name}的生日`);
  }
  return names;
}

export function calendar(ui, parent, profiles = []) {
  const index = ui.j.calendarIndex();

  if (!ui.calendarMode) {
    ui.calendarMode = index.defaultMode === "year" ? "year" : "month";
  }
  if (ui.calendarMonth === undefined) ui.calendarMonth = index.latestMonth || "";
  if (ui.calendarYear === undefined) ui.calendarYear = index.latestYear || "";

  if (ui.calendarMode === "month" && !ui.calendarMonth && index.latestYear) {
    ui.calendarMode = "year";
    ui.calendarYear = index.latestYear;
  }

  const box = E("section", undefined, "sj-calendar");
  box.dataset.collapsed = String(!!ui.calendarCollapsed);
  box.append(E("small", "翻到故事发生的那一天"));

  const isYearMode = ui.calendarMode === "year";
  const bar = E("div", undefined, "sj-calendar-bar");

  if (isYearMode) {
    const moveYear = (delta) => {
      if (!ui.calendarYear) return;
      const next = String(Math.max(1000, Math.min(9999, Number(ui.calendarYear) + delta))).padStart(4, "0");
      ui.calendarYear = next;
      ui.calendarDay = "";
      ui.calendarCollapsed = false;
      ui.calendarFilter = next;
    };
    ui.button(bar, "‹ 上一年", () => moveYear(-1)).disabled = !ui.calendarYear;
    bar.append(
      E("strong", ui.calendarYear ? `${ui.calendarYear} 年` : "剧情日期待识别"),
    );
    ui.button(bar, "下一年 ›", () => moveYear(1)).disabled = !ui.calendarYear;
  } else {
    const moveMonth = (delta) => {
      if (!ui.calendarMonth) return;
      const [y, m] = ui.calendarMonth.split("-").map(Number);
      const d = new Date(Date.UTC(y, m - 1 + delta, 1));
      ui.calendarMonth =
        String(d.getUTCFullYear()).padStart(4, "0") +
        "-" +
        String(d.getUTCMonth() + 1).padStart(2, "0");
      ui.calendarYear = ui.calendarMonth.slice(0, 4);
      ui.calendarDay = "";
      ui.calendarCollapsed = false;
      ui.calendarFilter = ui.calendarMonth;
    };
    ui.button(bar, "‹ 上个月", () => moveMonth(-1)).disabled = !ui.calendarMonth;
    bar.append(
      E(
        "strong",
        ui.calendarMonth
          ? `${ui.calendarMonth.slice(0, 4)} 年 ${Number(ui.calendarMonth.slice(5, 7))} 月`
          : "剧情日期待识别",
      ),
    );
    ui.button(bar, "下个月 ›", () => moveMonth(1)).disabled = !ui.calendarMonth;
  }
  box.append(bar);

  const toolbar = E("div", undefined, "sj-inline-row");
  const toggle = ui.button(
    toolbar,
    ui.calendarCollapsed ? "展开日历" : "收起日历",
    () => {
      ui.calendarCollapsed = !ui.calendarCollapsed;
      ui.render();
    },
  );
  toggle.className = "sj-calendar-toggle";
  toggle.setAttribute("aria-expanded", String(!ui.calendarCollapsed));

  if (index.latestYear) {
    ui.button(
      toolbar,
      isYearMode ? "切回月历" : "按年浏览",
      () => {
        if (isYearMode) {
          ui.calendarMode = "month";
          if (!ui.calendarMonth && index.latestMonth) {
            ui.calendarMonth = index.latestMonth;
          }
          if (ui.calendarMonth) ui.calendarFilter = ui.calendarMonth;
        } else {
          ui.calendarMode = "year";
          ui.calendarYear =
            (ui.calendarMonth && ui.calendarMonth.slice(0, 4)) ||
            ui.calendarYear ||
            index.latestYear;
          ui.calendarDay = "";
          ui.calendarFilter = ui.calendarYear;
        }
        ui.calendarCollapsed = false;
      },
    ).className = "sj-calendar-toggle";
  }
  box.append(toolbar);

  if (isYearMode) {
    if (index.years.length > 1) {
      const yearRow = E("div", undefined, "sj-calendar-shortcuts");
      for (const yr of index.years) {
        const btn = ui.button(yearRow, `${yr} 年`, () => {
          ui.calendarYear = yr;
          ui.calendarDay = "";
          ui.calendarFilter = yr;
        });
        if (ui.calendarYear === yr) btn.classList.add("sj-selected");
      }
      box.append(yearRow);
    }
    if (ui.calendarYear) {
      const monthsGrid = E("div", undefined, "sj-year-grid");
      for (let m = 1; m <= 12; m++) {
        const ym = `${ui.calendarYear}-${String(m).padStart(2, "0")}`;
        const count = index.byMonth[ym]?.length ?? 0;
        const b = ui.button(monthsGrid, `${m} 月`, () => {
          ui.calendarMode = "month";
          ui.calendarMonth = ym;
          ui.calendarDay = "";
          ui.calendarFilter = ym;
        });
        if (count) {
          b.classList.add("sj-has-story");
          b.append(E("small", `${count} 条`));
        }
      }
      box.append(monthsGrid);
      const yearCount = index.byYear[ui.calendarYear]?.length ?? 0;
      box.append(
        E(
          "small",
          yearCount
            ? `${ui.calendarYear} 年共有 ${yearCount} 条剧情记录（仅含年份或季节的记录保留原精度，不虚构月份）。`
            : `${ui.calendarYear} 年暂未记录到该年份的剧情。`,
        ),
      );
    }
  } else {
    const jump = E("input");
    jump.type = "month";
    jump.value = ui.calendarMonth || "";
    jump.setAttribute("aria-label", "跳到剧情月份");
    jump.onchange = () => {
      if (!jump.value) return;
      ui.calendarMonth = jump.value;
      ui.calendarYear = jump.value.slice(0, 4);
      ui.calendarDay = "";
      ui.calendarFilter = jump.value;
      ui.render();
    };
    box.append(jump);

    if (ui.calendarMonth) {
      const [y, m] = ui.calendarMonth.split("-").map(Number);
      const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const offset = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
      const grid = E("div", undefined, "sj-calendar-grid");
      for (const day of ["一", "二", "三", "四", "五", "六", "日"]) {
        grid.append(E("small", day));
      }
      for (let i = 0; i < offset; i++) grid.append(E("span"));
      for (let day = 1; day <= days; day++) {
        const date = ui.calendarMonth + "-" + String(day).padStart(2, "0");
        const count = index.byDate[date]?.length ?? 0;
        const b = ui.button(grid, String(day), () => {
          ui.calendarCollapsed = true;
          ui.calendarDay = date;
          ui.calendarFilter = date;
        });
        b.setAttribute(
          "aria-label",
          date + (count ? `，${count} 条剧情` : "，暂无精确日期记录"),
        );
        if (ui.calendarDay === date) b.classList.add("sj-selected");
        if (count) b.classList.add("sj-has-story");

        const names = [
          ...new Set([
            ...datesOn(ui.j.db, date).map((a) => a.name),
            ...profileBirthdaysOn(profiles, date),
            ...holidaysOn(date),
          ]),
        ];
        if (names.length) {
          b.append(E("small", names.join(" / ")));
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
  }

  const buttons = E("div", undefined, "sj-calendar-shortcuts");
  if (isYearMode && ui.calendarYear) {
    ui.button(buttons, "整年剧情", () => {
      ui.calendarDay = "";
      ui.calendarFilter = ui.calendarYear;
    });
  } else if (ui.calendarMonth) {
    ui.button(buttons, "整月剧情", () => {
      ui.calendarDay = "";
      ui.calendarFilter = ui.calendarMonth;
    });
  }
  if (index.defaultPeriod) {
    ui.button(buttons, "最近剧情", () => {
      if (index.latestMonth) {
        ui.calendarMode = "month";
        ui.calendarMonth = index.latestMonth;
        ui.calendarYear = index.latestMonth.slice(0, 4);
        ui.calendarFilter = index.latestMonth;
      } else {
        ui.calendarMode = "year";
        ui.calendarYear = index.latestYear;
        ui.calendarFilter = index.latestYear;
      }
      ui.calendarDay = "";
    });
  }
  ui.button(buttons, `日期待确认${index.undatedCount ? ` (${index.undatedCount})` : ""}`, () => {
    ui.calendarFilter = "undated";
    ui.calendarDay = "";
  });
  box.append(buttons);
  box.append(
    E(
      "small",
      "圆点表示当天存在剧情记录（含尚未生成摘要的正文）。仅有年份或月份的记录保留原精度，不虚构具体日期。",
    ),
  );
  parent.append(box);
}

export function calendarMatch(ui, item) {
  const value = item?.date?.value ?? "";
  if (ui.calendarFilter === "undated") return !value;
  if (!ui.calendarFilter) return false;
  return value.startsWith(ui.calendarFilter);
}
