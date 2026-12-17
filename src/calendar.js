import { datesOn, holidaysOn } from "./important-dates.js";
import { validDate } from "./time.js";
import { E } from "./ui-dom.js";

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
const isoDay = (date) => date.toISOString().slice(0, 10);
const asDate = (date) => new Date(date + "T00:00:00Z");

function shiftDay(date, delta) {
  const next = asDate(date);
  next.setUTCDate(next.getUTCDate() + delta);
  return next.getUTCFullYear() >= 1 && next.getUTCFullYear() <= 9999
    ? isoDay(next) : "";
}

function profileBirthdaysOn(profiles, isoDate) {
  const md = isoDate.slice(5);
  return (profiles ?? [])
    .filter((p) => p?.name && p.birthday &&
      (p.birthday.length === 10 ? p.birthday.slice(5) : p.birthday) === md)
    .map((p) => `${p.name}的生日`);
}

const following = new WeakMap();

export function weekDays(focus) {
  return validDate(focus) && focus.length === 10 ? Array.from({length:7}, (_, i) => shiftDay(focus, i - 3)) : [];
}

export function calendar(ui, parent, profiles = []) {
  const index = ui.j.calendarIndex();
  const latest = index.entries.reduce((best, e) =>
    e.reliable && validDate(e.date?.value) && e.date.value.length === 10 && (!best || e.index > best.index) ? e : best, null);
  const recentDay = latest?.date.value || "";
  const key = JSON.stringify([ui.j.db.bookId, ui.j.db.activeBranchId]);
  const prior = following.get(ui);
  if (prior && prior.key !== key) {
    ui.calendarFilter = ui.calendarMode = "";
    ui.calendarMonth = ui.calendarYear = undefined;
  }
  if (!ui.calendarMode) {
    ui.calendarMode = "week";
    ui.calendarCollapsed = true;
  }
  if (ui.calendarMonth === undefined) ui.calendarMonth = index.latestMonth || "";
  if (ui.calendarYear === undefined) ui.calendarYear = index.latestYear || "";
  if (!ui.calendarFilter || (prior?.auto && ui.calendarMode === "week" && prior.filter === ui.calendarFilter)) {
    ui.calendarDay = recentDay;
    ui.calendarFilter = recentDay || index.defaultPeriod || "undated";
    ui.calendarMonth = recentDay.slice(0, 7) || index.latestMonth || "";
    ui.calendarYear = recentDay.slice(0, 4) || index.latestYear || "";
    following.set(ui, {key, auto:true, filter:ui.calendarFilter});
  } else if (prior?.filter !== ui.calendarFilter || ui.calendarMode !== "week") {
    following.set(ui, {key, auto:false});
  }

  const mode = ui.calendarMode;
  const box = E("section", undefined, "sj-calendar");
  box.dataset.mode = mode;
  box.dataset.collapsed = String(mode === "week");
  box.title = "圆点表示当天剧情记录数，包含尚未生成摘要的正文。";

  const selectDay = (date) => {
    ui.calendarMode = "week";
    ui.calendarCollapsed = true;
    following.set(ui, {key, auto:false});
    ui.calendarDay = date;
    ui.calendarMonth = date.slice(0, 7);
    ui.calendarYear = date.slice(0, 4);
    ui.calendarFilter = date;
  };
  const focus = ui.calendarDay || (ui.calendarMonth && (mode !== "week" || !following.get(ui)?.auto)
    ? ui.calendarMonth + "-01" : recentDay);
  const move = (delta) => {
    if (mode === "week") {
      const next = focus && shiftDay(focus, delta * 7);
      if (next) selectDay(next);
    } else if (mode === "year") {
      const next = Number(ui.calendarYear) + delta;
      if (next < 1 || next > 9999) return;
      ui.calendarYear = String(next).padStart(4, "0");
      ui.calendarDay = "";
      ui.calendarFilter = ui.calendarYear;
    } else if (ui.calendarMonth) {
      const next = asDate(ui.calendarMonth + "-01");
      next.setUTCMonth(next.getUTCMonth() + delta);
      if (next.getUTCFullYear() < 1 || next.getUTCFullYear() > 9999) return;
      ui.calendarMonth = isoDay(next).slice(0, 7);
      ui.calendarYear = ui.calendarMonth.slice(0, 4);
      ui.calendarDay = "";
      ui.calendarFilter = ui.calendarMonth;
    }
  };

  const bar = E("div", undefined, "sj-calendar-bar");
  const unit = mode === "week" ? "周" : mode === "year" ? "年" : "月";
  const previous = ui.button(bar, "‹", () => move(-1));
  previous.setAttribute("aria-label", "上一" + unit);
  previous.title = "上一" + unit;
  previous.disabled = mode === "year" ? !ui.calendarYear : !focus;
  bar.append(E("strong", mode === "year"
    ? (ui.calendarYear ? `${ui.calendarYear} 年` : "剧情日期待识别")
    : ui.calendarMonth
      ? `${ui.calendarMonth.slice(0, 4)} 年 ${Number(ui.calendarMonth.slice(5))} 月`
      : ui.calendarYear ? `${ui.calendarYear} 年` : "日期待确认"));
  const next = ui.button(bar, "›", () => move(1));
  next.setAttribute("aria-label", "下一" + unit);
  next.title = "下一" + unit;
  next.disabled = previous.disabled;

  const monthToggle = ui.button(bar, mode === "month" ? "收起月历" : "展开月历", () => {
    if (mode === "month" && recentDay && recentDay.startsWith(ui.calendarMonth)) return selectDay(recentDay);
    ui.calendarMode = mode === "month" ? "week" : "month";
    ui.calendarCollapsed = ui.calendarMode === "week";
    if (ui.calendarMode === "month") {
      ui.calendarMonth ||= index.latestMonth;
      ui.calendarDay = "";
      ui.calendarFilter = ui.calendarMonth;
    }
  });
  monthToggle.className = "sj-calendar-toggle";
  monthToggle.disabled = mode === "week" && !ui.calendarMonth;
  monthToggle.setAttribute("aria-expanded", String(mode === "month"));
  const yearToggle = ui.button(bar, mode === "year" ? "周历" : "按年", () => {
    ui.calendarMode = mode === "year" ? "week" : "year";
    ui.calendarCollapsed = ui.calendarMode === "week";
    if (ui.calendarMode === "year") {
      ui.calendarYear = ui.calendarMonth?.slice(0, 4) || ui.calendarYear || index.latestYear;
      ui.calendarDay = "";
      ui.calendarFilter = ui.calendarYear;
    }
  });
  yearToggle.className = "sj-calendar-toggle";
  yearToggle.disabled = !ui.calendarYear;
  yearToggle.setAttribute("aria-expanded", String(mode === "year"));
  box.append(bar);

  const renderDay = (grid, date, week = false) => {
    const count = index.byDate[date]?.length ?? 0;
    const day = Number(date.slice(8));
    const b = ui.button(grid, week ? undefined : String(day), () => selectDay(date));
    b.dataset.date = date;
    b.dataset.count = String(count);
    if (week) {
      b.className = "sj-week-day";
      b.append(E("small", WEEKDAYS[(asDate(date).getUTCDay() + 6) % 7]), E("span", String(day)));
    }
    const active = date === (ui.calendarDay || recentDay);
    if (active) b.classList.add("active", "sj-selected");
    else if (week) b.classList.add("sj-muted");
    b.setAttribute("aria-pressed", String(active));
    if (date === recentDay) b.setAttribute("aria-current", "date");
    if (count) b.classList.add("sj-has-story");
    const names = [...new Set([
      ...datesOn(ui.j.db, date).map((a) => a.name),
      ...profileBirthdaysOn(profiles, date),
      ...holidaysOn(date),
    ])];
    b.setAttribute("aria-label", date + `，${count} 条剧情` + (names.length ? "，" + names.join("、") : ""));
    b.title = b.getAttribute("aria-label");
    if (names.length) {
      b.classList.add("sj-important-day");
      if (!week) b.append(E("small", names.join(" / ")));
    }
  };

  if (mode === "week") {
    if (focus) {
      const strip = E("div", undefined, "sj-week-strip");
      strip.setAttribute("aria-label", "剧情周历");
      for (const day of weekDays(focus)) {
        if (day) renderDay(strip, day, true);
        else strip.append(E("span"));
      }
      box.append(strip);
    } else {
      box.append(E("small", "暂无具体月份，可按年浏览或查看下方待确认记录。", "sj-calendar-empty"));
    }
  } else if (mode === "year") {
    if (index.years.length > 1) {
      const years = E("div", undefined, "sj-calendar-shortcuts");
      for (const yr of index.years) {
        const btn = ui.button(years, `${yr} 年`, () => {
          ui.calendarYear = yr;
          ui.calendarDay = "";
          ui.calendarFilter = yr;
        });
        if (ui.calendarYear === yr) btn.classList.add("sj-selected");
      }
      box.append(years);
    }
    if (ui.calendarYear) {
      const grid = E("div", undefined, "sj-year-grid");
      for (let m = 1; m <= 12; m++) {
        const ym = `${ui.calendarYear}-${String(m).padStart(2, "0")}`;
        const count = index.byMonth[ym]?.length ?? 0;
        const b = ui.button(grid, `${m} 月`, () => {
          ui.calendarMode = "month";
          ui.calendarCollapsed = false;
          ui.calendarMonth = ym;
          ui.calendarDay = "";
          ui.calendarFilter = ym;
        });
        b.dataset.count = String(count);
        if (count) {
          b.classList.add("sj-has-story");
          b.append(E("small", `${count} 条`));
        }
      }
      box.append(grid);
    }
  } else {
    const jump = E("input");
    jump.type = "month";
    jump.value = ui.calendarMonth || "";
    jump.setAttribute("aria-label", "跳到剧情月份");
    jump.onchange = () => {
      if (!/^\d{4}-\d{2}$/.test(jump.value)) return;
      ui.calendarMonth = jump.value;
      ui.calendarYear = jump.value.slice(0, 4);
      ui.calendarDay = "";
      ui.calendarFilter = jump.value;
      ui.render();
    };
    box.append(jump);
    if (ui.calendarMonth) {
      const first = asDate(ui.calendarMonth + "-01");
      const end = asDate(ui.calendarMonth + "-01");
      end.setUTCMonth(end.getUTCMonth() + 1);
      end.setUTCDate(0);
      const grid = E("div", undefined, "sj-calendar-grid");
      for (const day of WEEKDAYS) grid.append(E("small", day));
      for (let i = 0; i < (first.getUTCDay() + 6) % 7; i++) grid.append(E("span"));
      for (let day = 1; day <= end.getUTCDate(); day++)
        renderDay(grid, ui.calendarMonth + "-" + String(day).padStart(2, "0"));
      box.append(grid);
    }
  }

  if (mode !== "week") {
    const buttons = E("div", undefined, "sj-calendar-shortcuts");
    const period = mode === "year" ? ui.calendarYear : ui.calendarMonth;
    if (period) ui.button(buttons, mode === "year" ? "整年剧情" : "整月剧情", () => {
      ui.calendarDay = "";
      ui.calendarFilter = period;
    });
    ui.button(buttons, "最近剧情", () => {
      ui.calendarMode = "week";
      ui.calendarCollapsed = true;
      ui.calendarMonth = index.latestMonth || "";
      ui.calendarYear = index.latestYear || "";
      ui.calendarDay = recentDay;
      ui.calendarFilter = recentDay || index.defaultPeriod || "undated";
      following.set(ui, {key, auto:true, filter:ui.calendarFilter});
    });
    ui.button(buttons, `日期待确认${index.undatedCount ? ` (${index.undatedCount})` : ""}`, () => {
      ui.calendarFilter = "undated";
      ui.calendarDay = "";
    });
    box.append(buttons);
  }
  parent.append(box);
}

export function calendarMatch(ui, item) {
  const value = item?.date?.value ?? "";
  if (ui.calendarFilter === "undated") return !value;
  if (!ui.calendarFilter) return false;
  return value.startsWith(ui.calendarFilter);
}
