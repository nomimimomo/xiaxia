const pad = n => String(n).padStart(2, "0");
const valid = ms => Number.isFinite(ms) && Number.isFinite(new Date(ms).getTime());
const day = 86400000;

export function localDateKey(ms) {
  if (!valid(ms)) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function civil(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

export function computeCompanionDays(minTs, nowMs = Date.now()) {
  if (!valid(minTs) || !valid(nowMs)) return null;
  return (civil(nowMs) - civil(minTs)) / day + 1;
}

export function computeStreak(activeDateKeys, nowMs = Date.now()) {
  const keys = new Set(activeDateKeys);
  let cursor = civil(nowMs);
  const active = () => keys.has(new Date(cursor).toISOString().slice(0, 10));
  const today = active();
  if (!today) cursor -= day;
  let streak = 0;
  while (active()) {
    streak++;
    cursor -= day;
  }
  return { streak, status: today ? "active_today" : streak ? "pending_today" : "broken" };
}

// One-based month. Null cells are outside the selected month.
export function buildHeatmapMonthMatrix(dailyBuckets, year, month, { weekStartsMonday = false } = {}) {
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new RangeError("month");
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const cells = Array((first + (weekStartsMonday ? 6 : 0)) % 7).fill(null);
  for (let i = 1; i <= count; i++) {
    const dateKey = `${year}-${pad(month)}-${pad(i)}`;
    const bucket = dailyBuckets instanceof Map ? dailyBuckets.get(dateKey) : dailyBuckets[dateKey];
    const totalFloors = bucket?.totalFloors ?? (Number.isFinite(bucket) ? bucket : 0);
    const level = [1, 5, 10, 20].filter(n => totalFloors >= n).length;
    cells.push({ dateKey, totalFloors, level });
  }
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));
}

function time(ms) {
  if (!valid(ms)) return null;
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function buildDailyReceipt(dateKey, bucket = {}) {
  const { totalFloors = 0, userFloors = 0, charFloors = 0, visibleChars = 0 } = bucket;
  return {
    dateKey, totalFloors, userFloors, charFloors, visibleChars,
    firstTimeHHMM: time(bucket.minTs), lastTimeHHMM: time(bucket.maxTs),
    speakers: (bucket.speakers ?? []).map(({ speakerName, isUser, floors, visibleChars }) =>
      ({ speakerName, isUser, floors, visibleChars })),
    branchRanges: (bucket.branchRanges ?? []).map(({ branchId, start, end }) => ({ branchId, start, end })),
  };
}
