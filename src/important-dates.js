import { validDate } from "./time.js";
export const importantWords =
  /生日|相识|初遇|求婚|结婚|婚礼|离别|忌日|逝世|去世|死亡|分手|决裂|失去|重逢|毕业|周年/;
export function importantCandidates(db) {
  const linked = new Set(db.anniversaries.flatMap((a) => a.sources ?? []));
  const records = db.records.filter(
    (r) =>
      r.valid &&
      !r.retired &&
      r.date.value?.length === 10 &&
      !r.date.conflict &&
      !r.date.anchorInvalid &&
      !linked.has(r.id) &&
      !db.settings.dismissedDates?.includes(r.id) &&
      importantWords.test(r.text),
  );
  const archived = db.archives
    .filter((a) => a.valid && importantWords.test(a.text))
    .flatMap((a) => {
      const lines = a.text.split(/[。！？\n]/);
      return lines.flatMap((text, index) => {
        const value = text.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
        const id = a.id + ":" + index;
        if (
          !value ||
          !validDate(value) ||
          !importantWords.test(text) ||
          db.settings.dismissedDates?.includes(id) ||
          db.anniversaries.some(
            (x) =>
              x.date === value &&
              x.sources?.some((s) => a.sources.some((v) => v.id === s)),
          )
        )
          return [];
        return [
          { id, text, date: { value }, sources: a.sources.map((x) => x.id) },
        ];
      });
    });
  return [...records, ...archived];
}
export function datesOn(db, date) {
  return db.anniversaries.filter(
    (a) =>
      a.valid &&
      (a.repeat === "year"
        ? a.date.length === 10 && a.date.slice(4) === date.slice(4)
        : a.date === date),
  );
}
const solar = {
  "01-01": "元旦",
  "02-14": "情人节",
  "03-08": "妇女节",
  "05-01": "劳动节",
  "06-01": "儿童节",
  "10-01": "国庆节",
  "12-25": "圣诞节",
};
const lunar = {
  "1-1": "春节",
  "1-15": "元宵节",
  "5-5": "端午节",
  "7-7": "七夕",
  "8-15": "中秋节",
  "9-9": "重阳节",
  "12-8": "腊八节",
};
export function holidaysOn(date) {
  if (date.length !== 10 || !validDate(date)) return [];
  const result = solar[date.slice(5)] ? [solar[date.slice(5)]] : [];
  try {
    const parts = new Intl.DateTimeFormat("en-u-ca-chinese", {
      month: "numeric",
      day: "numeric",
      timeZone: "UTC",
    }).formatToParts(new Date(date + "T12:00:00Z"));
    const month = parts.find((x) => x.type === "month")?.value,
      day = parts.find((x) => x.type === "day")?.value;
    if (lunar[month + "-" + day]) result.push(lunar[month + "-" + day]);
  } catch {
    /* Unsupported calendar leaves solar holidays available. */
  }
  return result;
}
export function unarchivedRecords(db) {
  const covered = new Set(
    db.archives
      .filter((a) => a.valid)
      .flatMap((a) =>
        a.sources
          .filter((s) =>
            db.records.some(
              (r) => r.id === s.id && r.valid && r.revision === s.revision,
            ),
          )
          .map((s) => s.id),
      ),
  );
  return db.records
    .filter((r) => r.valid && !r.retired && !covered.has(r.id))
    .sort((a, b) => a.index - b.index);
}
export function bindLongPress(node, action) {
  let timer, start;
  const clear = () => {
    clearTimeout(timer);
    timer = null;
  };
  node.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button,input,textarea,select,a"))
      return;
    start = [e.clientX, e.clientY];
    timer = setTimeout(() => {
      timer = null;
      action();
    }, 650);
  });
  node.addEventListener("pointermove", (e) => {
    if (start && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 10)
      clear();
  });
  for (const name of ["pointerup", "pointercancel", "pointerleave"])
    node.addEventListener(name, clear);
  node.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    clear();
    action();
  });
}
