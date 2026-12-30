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

async function calculate(sources, options, signal) {
  const failedFiles = [], branches = [], dailyBuckets = {};
  const progress = { scanned: 0, onProgress: options.onProgress };
  const totals = bucket();
  let excludedCount = 0, undatedCount = 0;
  for (const [index, source] of sources.entries()) {
    signal.throwIfAborted();
    const raw = source?.id ?? source?.branchId ?? source?.fileName;
    const id = typeof raw === "string" && raw.trim() && !/^unknown$/i.test(raw.trim())
      ? raw : Number.isSafeInteger(raw) ? String(raw) : `#${index + 1}`;
    try {
      const branch = await readBranch(source, id, signal, progress);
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
      if (fresh) count(totals, sig);
      addRange(totals, id, floor);
      const key = localDateKey(sig.tsMs);
      if (!key) {
        if (fresh) undatedCount++;
        return;
      }
      const b = dailyBuckets[key] ??= bucket();
      if (fresh) count(b, sig);
      addRange(b, id, floor);
    },
  });
  let step, processed = 0;
  while (true) {
    signal.throwIfAborted();
    step = scan.next();
    if (step.done) break;
    if (++processed % BATCH_SIZE === 0) await pause();
  }
  rank(totals);
  for (const b of Object.values(dailyBuckets)) rank(b);
  const now = options.nowMs ?? Date.now();
  return { ...totals, status: failedFiles.length ? "partial" : "complete", failedFiles,
    excludedCount, undatedCount, dailyBuckets, suspectedDuplicates: step.value.suspectedDuplicates,
    companionDays: computeCompanionDays(totals.minTs, now), streak: computeStreak(Object.keys(dailyBuckets), now) };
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
