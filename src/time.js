export const unknownDate = () => ({
  value: "",
  precision: "unknown",
  basis: "",
});
const pad = (n) => String(n).padStart(2, "0");
export function validDate(value) {
  if (!/^\d{4}(?:-\d{2}){0,2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (y < 1000 || y > 9999 || (m !== undefined && (m < 1 || m > 12)))
    return false;
  return (
    d === undefined || (d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate())
  );
}
function numeral(raw) {
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits = "零一二三四五六七八九";
  if (raw === "两") return 2;
  if (raw.includes("十")) {
    const [a, b] = raw.split("十");
    return (a ? digits.indexOf(a) : 1) * 10 + (b ? digits.indexOf(b) : 0);
  }
  return digits.indexOf(raw);
}
export function recognizeDate(text, anchor = "") {
  text = String(text ?? "").replace(/[０-９]/g,c=>String(c.charCodeAt(0)-65296)).replace(/(\d{4})\s*年\s*/g,"$1年").replace(/(\d{1,2})\s*月\s*/g,"$1月");
  // Match full ISO dates before year-only candidates; month precision has no
  // requirement for a trailing separator, unlike the earlier implementation.
  const regex =
    /(?<!\d)(\d{4})(?:(?:年\s*(?:(\d{1,2})月\s*(?:(\d{1,2})(?:日|号))?)?(春季|夏季|秋季|冬季|春|夏|秋|冬)?)|(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)|(?=$|[^\d]))/g;
  const candidates = [];
  for (const m of text.matchAll(regex)) {
    const year = m[1],
      month = m[2] ?? m[5],
      day = m[3] ?? m[6],
      season = m[4] ?? "";
    const value =
      year + (month ? "-" + pad(month) : "") + (day ? "-" + pad(day) : "");
    if (!validDate(value)) continue;
    candidates.push({
      value,
      precision: day ? "day" : month ? "month" : season ? "season" : "year",
      season,
      basis: m[0],
    });
  }
  if (candidates.length)
    return {
      ...candidates.slice().sort((a,b)=>b.value.length-a.value.length)[0],
      candidates,
      conflict:
        candidates.some(a=>candidates.some(b=>!(a.value.startsWith(b.value)||b.value.startsWith(a.value))||(a.season&&b.season&&a.season!==b.season))),
    };
  if (!validDate(anchor)) return unknownDate();
  const yearRel = text.match(/([一二两三四五六七八九十\d]+)年([前后])/);
  if (yearRel) {
    const n = numeral(yearRel[1]);
    if (n > 0 && n < 1000) {
      const value = String(
        Number(anchor.slice(0, 4)) + n * (yearRel[2] === "前" ? -1 : 1),
      );
      return validDate(value)
        ? {
            value,
            precision: "year",
            inferred: true,
            basis: anchor + " / " + yearRel[0],
          }
        : unknownDate();
    }
  }
  let dayDelta = null,
    monthDelta = null;
  const day = text.match(/([一二两三四五六七八九十\d]+)天([前后])/);
  const month = text.match(/([一二两三四五六七八九十\d]+)个?月([前后])/);
  if (day) dayDelta = numeral(day[1]) * (day[2] === "前" ? -1 : 1);
  else if (/第二天|次日|翌日/.test(text)) dayDelta = 1;
  else if (/前一天|昨日|昨天/.test(text)) dayDelta = -1;
  if (month) monthDelta = numeral(month[1]) * (month[2] === "前" ? -1 : 1);
  else if (/上个月/.test(text)) monthDelta = -1;
  else if (/下个月/.test(text)) monthDelta = 1;
  if (dayDelta !== null && anchor.length === 10) {
    const d = new Date(anchor + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + dayDelta);
    return {
      value: d.toISOString().slice(0, 10),
      precision: "day",
      inferred: true,
      basis: anchor + " / " + text,
    };
  }
  if (monthDelta !== null && anchor.length >= 7) {
    const [y, m] = anchor.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 1 + monthDelta, 1));
    return {
      value: d.toISOString().slice(0, 7),
      precision: "month",
      inferred: true,
      basis: anchor + " / " + text,
    };
  }
  return unknownDate();
}
