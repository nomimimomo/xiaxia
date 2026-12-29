export const unknownDate = () => ({
  value: "",
  precision: "unknown",
  basis: "",
});

const pad = (n) => String(n).padStart(2, "0");

export function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}(?:-\d{2}){0,2}$/.test(value))
    return false;
  const [y, m, d] = value.split("-").map(Number);
  if (y < 1000 || y > 9999 || (m !== undefined && (m < 1 || m > 12)))
    return false;
  return (
    d === undefined || (d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate())
  );
}

export function formatDateLabel(date) {
  const value = typeof date === "string" ? date : (date?.value ?? "");
  const season = typeof date === "object" ? (date?.season ?? "") : "";
  if (!value) return "日期待确认";
  if (value.length === 10) return value;
  if (value.length === 7) return `${value.slice(0, 4)}年${Number(value.slice(5, 7))}月`;
  if (value.length === 4) return `${value}年${season}`;
  return value;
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

const NON_YEAR_BEFORE =
  /(?:第|#|No\.?|ID|uid|楼层|编号|预算|消费|花费|花了|售价|价格|金额|总额|共计|总共|约有?|超过|多达|大概|将近|¥|￥|\$|€|£)\s*$/i;
const NON_YEAR_AFTER =
  /^\s*(?:楼|层|元|块|毛|分钱|币|美元|美金|英镑|日元|欧元|刀|万|千|百|token|tokens|字|词|步|米|千米|公里|厘米|毫米|km|m|kg|g|克|斤|两|吨|ml|毫升|升|秒|分钟|小时|点钟|%|次|遍|回|人|名|位|个|条|件|本|张|页|篇|室|房|号房|班|届|岁)/i;

const months = "January February March April May June July August September October November December".toLowerCase().split(" ");
const monthPattern = months.flatMap(x => [x, x.slice(0, 3)]).join("|");
const englishDate = new RegExp(String.raw`\b(?:(${monthPattern})\.?\s+(\d{1,2})(?:st|nd|rd|th)?|(\d{1,2})(?:st|nd|rd|th)?\s+(${monthPattern}))\b(?:,?\s+(\d{4})\b)?`, "gi");
const eras = {
  令和: ["2019-05-01", "9999-12-31"],
  平成: ["1989-01-08", "2019-04-30"],
  昭和: ["1926-12-25", "1989-01-07"],
};

export function recognizeDate(text, anchor = "") {
  const evidence = new Map();
  const normalized = String(text ?? "")
    .replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 65296))
    .replace(/(令和|平成|昭和)(元|\d+)年(\d+)月(\d+)日/g, (raw, era, n, m, d) => {
      const [start, end] = eras[era];
      const year = +start.slice(0, 4) + (n === "元" ? 1 : +n) - 1;
      const value = year + "-" + pad(m) + "-" + pad(d);
      if (!validDate(value) || value < start || value > end) return " ";
      evidence.set(value, raw);
      return value;
    })
    .replace(englishDate,
      (raw, a, b, c, d, y, i, input) => {
        const name = (a || d).toLowerCase();
        const m = months.findIndex(x => x === name || x.slice(0, 3) === name) + 1;
        if (!m || (name === "may" && a && !y && (/^\s+people\b/i.test(input.slice(i + raw.length)) || a === "may"))) return raw;
        const value = (y ? y + "年" : "") + m + "月" + (b || c) + "日";
        evidence.set(value, raw);
        return value;
      })
    .replace(/(\d{4})\s*年\s*/g, "$1年")
    .replace(/(\d{1,2})\s*月\s*/g, "$1月");
  const trimmed = normalized.trim();
  const candidates = [];

  // 1) Explicit structured dates: YYYY年(M月(D日/号))?(季节)? or YYYY[-/.]M([-/.]D)?
  const explicitRegex =
    /(?<!\d)(\d{4})(?:(?:年(?:(\d{1,2})月(?:(\d{1,2})(?:日|号))?)?(春季|夏季|秋季|冬季|春|夏|秋|冬)?)|(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?(?!\d)))/g;
  for (const m of normalized.matchAll(explicitRegex)) {
    const year = m[1],
      month = m[2] ?? m[5],
      day = m[3] ?? m[6],
      season = m[4] ?? "";
    const before = normalized.slice(Math.max(0, m.index - 12), m.index);
    const after = normalized.slice(
      m.index + m[0].length,
      m.index + m[0].length + 12,
    );
    // Reject decimal numbers like "2032.5元" or "1200.50" when matched via dot separator without day.
    if (
      m[5] &&
      !m[6] &&
      m[0].includes(".") &&
      (NON_YEAR_BEFORE.test(before) || NON_YEAR_AFTER.test(after))
    )
      continue;
    const value =
      year + (month ? "-" + pad(month) : "") + (day ? "-" + pad(day) : "");
    if (!validDate(value)) continue;
    candidates.push({
      value,
      precision: day ? "day" : month ? "month" : season ? "season" : "year",
      season,
      basis: evidence.get(m[0]) ?? m[0],
    });
  }

  // 2) Bare 4-digit year ONLY when the entire trimmed input is a year, or explicitly cued as a year.
  if (!candidates.length) {
    if (/^\d{4}$/.test(trimmed) && validDate(trimmed)) {
      candidates.push({
        value: trimmed,
        precision: "year",
        season: "",
        basis: trimmed,
      });
    } else {
      const cuedYear =
        /(?:公元|西元|年份\s*[:：]?\s*|\byear\s+|\bin\s+)(\d{4})(?!\d)/gi;
      for (const m of normalized.matchAll(cuedYear)) {
        const year = m[1];
        const after = normalized.slice(
          m.index + m[0].length,
          m.index + m[0].length + 12,
        );
        if (NON_YEAR_AFTER.test(after) || !validDate(year)) continue;
        candidates.push({
          value: year,
          precision: "year",
          season: "",
          basis: m[0].trim(),
        });
      }
    }
  }

  if (candidates.length) {
    return {
      ...candidates.slice().sort((a, b) => b.value.length - a.value.length)[0],
      candidates,
      conflict: candidates.some((a) =>
        candidates.some(
          (b) =>
            !(a.value.startsWith(b.value) || b.value.startsWith(a.value)) ||
            (a.season && b.season && a.season !== b.season),
        ),
      ),
    };
  }

  if (!validDate(anchor)) return unknownDate();

  // Month+day without explicit year when a valid anchor year exists (never fabricates without anchor).
  const mdMatch = normalized.match(
    /(?<!\d|\d{4}年)(\d{1,2})月(\d{1,2})(?:日|号)(?!\d)/,
  );
  if (mdMatch) {
    const year = +anchor.slice(0, 4) + (anchor.slice(5, 7) === "12" && +mdMatch[1] === 1 ? 1 : 0);
    const candidate = year + "-" + pad(mdMatch[1]) + "-" + pad(mdMatch[2]);
    if (validDate(candidate)) {
      return {
        value: candidate,
        precision: "day",
        inferred: true,
        basis: anchor + " / " + (evidence.get(mdMatch[0]) ?? mdMatch[0]),
      };
    }
  }

  const yearRel = normalized.match(/([一二两三四五六七八九十\d]+)年([前后])/);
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
  const day = normalized.match(/([一二两三四五六七八九十\d]+)天([前后])/);
  const month = normalized.match(/([一二两三四五六七八九十\d]+)个?月([前后])/);
  if (day) dayDelta = numeral(day[1]) * (day[2] === "前" ? -1 : 1);
  else if (/第二天|次日|翌日/.test(normalized)) dayDelta = 1;
  else if (/前一天|昨日|昨天/.test(normalized)) dayDelta = -1;
  if (month) monthDelta = numeral(month[1]) * (month[2] === "前" ? -1 : 1);
  else if (/上个月/.test(normalized)) monthDelta = -1;
  else if (/下个月/.test(normalized)) monthDelta = 1;

  if (dayDelta !== null && anchor.length === 10) {
    const d = new Date(anchor + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + dayDelta);
    return {
      value: d.toISOString().slice(0, 10),
      precision: "day",
      inferred: true,
      basis: anchor + " / " + normalized,
    };
  }
  if (monthDelta !== null && anchor.length >= 7) {
    const [y, m] = anchor.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 1 + monthDelta, 1));
    return {
      value: d.toISOString().slice(0, 7),
      precision: "month",
      inferred: true,
      basis: anchor + " / " + normalized,
    };
  }
  return unknownDate();
}
