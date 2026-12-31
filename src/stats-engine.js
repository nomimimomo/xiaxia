import { extractFloorSig, scanBranches } from "./stats-dedupe.js";
import { localDateKey, computeCompanionDays, computeStreak } from "./stats-calendar.js";

const BATCH_SIZE = 400;
const pause = () => globalThis.scheduler?.yield?.() ?? new Promise(resolve => setTimeout(resolve, 0));

function bucket() {
  return { totalFloors: 0, userFloors: 0, charFloors: 0, visibleChars: 0,
    minTs: null, maxTs: null, speakers: new Map(), branchRanges: [] };
}

function count(b, sig) {
  b.totalFloors++;
  b[sig.isUser ? "userFloors" : "charFloors"]++;
  b.visibleChars += sig.visibleChars;
  if (sig.tsMs !== null) {
    b.minTs = Math.min(b.minTs ?? Infinity, sig.tsMs);
    b.maxTs = Math.max(b.maxTs ?? -Infinity, sig.tsMs);
  }
  const { speakerKey, speakerName, isUser } = sig;
  if (!b.speakers.has(speakerKey)) b.speakers.set(speakerKey, { speakerName, isUser, floors: 0, visibleChars: 0 });
  const row = b.speakers.get(speakerKey);
  row.floors++;
  row.visibleChars += sig.visibleChars;
}

function rank(b) {
  b.speakers = [...b.speakers.values()].sort((a, z) => z.floors - a.floors);
}

function addRange(b, branchId, floor) {
  const last = b.branchRanges.at(-1);
  if (last?.branchId === branchId && last.end + 1 === floor) last.end = floor;
  else b.branchRanges.push({ branchId, start: floor, end: floor });
}

async function readBranch(source, id, signal, progress) {
  let cancel;
  const stopped = new Promise(resolve => {
    cancel = () => resolve(null);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    const messages = await Promise.race([source.loadMessages({ signal }), stopped]);
    if (!Array.isArray(messages)) throw new TypeError("Invalid archive");
    const floors = [];
    let excludedCount = 0;
    for (let i = 0; i < messages.length; i++) {
      signal.throwIfAborted();
      const sig = extractFloorSig(messages[i], i);
      if (sig) floors.push(sig);
      else excludedCount++;
      if (++progress.scanned % BATCH_SIZE === 0) {
        progress.onProgress?.({ scanned: progress.scanned });
        await pause();
      }
    }
    return { id, header: { main_chat: source.header?.main_chat }, floors, excludedCount };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function createIndex(label) {
  return { label, totals: bucket(), dailyBuckets: {}, firstNode: null, lastNode: null, thresholds: [] };
}

function record(view, sig, id, floor, key, fresh = true) {
  const b = view.totals;
  addRange(b, id, floor);
  if (fresh) {
    count(b, sig);
    const n = b.totalFloors;
    const target = { branchId: id, rawFloor: floor };
    view.firstNode ??= target;
    view.lastNode = target;
    if (n === 100 || n === 500 || n % 1000 === 0) view.thresholds.push({ ...target, floors: n });
  }
  if (!key) return;
  const day = view.dailyBuckets[key] ??= bucket();
  if (fresh) count(day, sig);
  addRange(day, id, floor);
}

function finish(view, now) {
  rank(view.totals);
  for (const b of Object.values(view.dailyBuckets)) rank(b);
  view.companionDays = computeCompanionDays(view.totals.minTs, now);
  view.streak = computeStreak(Object.keys(view.dailyBuckets), now);
}

async function calculate(sources, options, signal) {
  const failedFiles = [], branches = [];
  const progress = { scanned: 0, onProgress: options.onProgress };
  const merged = createIndex("合并"), perBranch = Object.create(null), originals = new Map();
  let excludedCount = 0, undatedCount = 0;
  for (const [index, source] of sources.entries()) {
    signal.throwIfAborted();
    const raw = source?.id ?? source?.branchId ?? source?.fileName;
    const base = typeof raw === "string" && raw.trim() && !/^unknown$/i.test(raw.trim())
      ? raw : Number.isSafeInteger(raw) ? String(raw) : `#${index + 1}`;
    let id = base;
    for (let suffix = 2; id === "MERGED" || Object.hasOwn(perBranch, id); suffix++) id = `${base} (${suffix})`;
    try {
      const branch = await readBranch(source, id, signal, progress);
      const label = typeof source.label === "string" ? source.label.trim() : "";
      perBranch[id] = createIndex(label && !/^unknown$/i.test(label) ? label : id);
      originals.set(id, branch.floors.values());
      branches.push(branch);
      excludedCount += branch.excludedCount;
    } catch {
      signal.throwIfAborted();
      failedFiles.push(id);
    }
  }

  const scan = scanBranches(branches, {
    onSuspectedDuplicate: options.onSuspectedDuplicate,
    onFloor(sig, fresh, id, floor) {
      // Dedupe returns the canonical node. A copied floor may have a different local date.
      const original = originals.get(id).next().value;
      const key = localDateKey(sig.tsMs);
      record(perBranch[id], original, id, floor, original.tsMs === sig.tsMs ? key : localDateKey(original.tsMs));
      record(merged, sig, id, floor, key, fresh);
      if (!key && fresh) undatedCount++;
    },
  });
  let step, processed = 0;
  while (true) {
    signal.throwIfAborted();
    step = scan.next();
    if (step.done) break;
    if (++processed % BATCH_SIZE === 0) await pause();
  }
  const now = options.nowMs ?? Date.now();
  finish(merged, now);
  for (const view of Object.values(perBranch)) finish(view, now);
  const { totals, firstNode, lastNode, thresholds, companionDays, streak } = merged;
  return { ...totals, status: failedFiles.length ? "partial" : "complete", failedFiles,
    excludedCount, undatedCount, dailyBuckets: merged.dailyBuckets, suspectedDuplicates: step.value.suspectedDuplicates,
    companionDays, streak, firstNode, lastNode, thresholds, perBranch };
}

// Pass one character/group's archives per run, including group 0.
// Sources: { id, header?: { main_chat }, loadMessages({ signal }) }. Floors are zero-based.
export function createStatsRunner() {
  let current = null, last = null;
  const abort = () => current?.abort();
  return {
    abort,
    clear() { abort(); last = null; },
    getLastCompleteReport: () => last,
    async run(sources, options = {}) {
      abort();
      const controller = current = new AbortController();
      const stop = () => controller.abort();
      const external = options.signal;
      external?.addEventListener("abort", stop, { once: true });
      if (external?.aborted) stop();
      try {
        const report = await calculate(sources, options, controller.signal);
        controller.signal.throwIfAborted();
        if (report.status === "complete") last = report;
        return report;
      } catch (error) {
        if (controller.signal.aborted) return { status: "aborted" };
        throw error;
      } finally {
        external?.removeEventListener("abort", stop);
        if (current === controller) current = null;
      }
    },
  };
}
