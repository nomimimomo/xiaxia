import { sha256Fallback } from "./crypto.js";
import { buildMediaFingerprint } from "./media-compat.js";

const segmenter = typeof Intl?.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const months = "January February March April May June July August September October November December".split(" ");
const lower = Date.UTC(2020, 0, 1);

function parseCalendar(value) {
  const iso = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(Z|[+-]\d\d:?\d\d)?)?$/i.exec(value);
  const ll = !iso && /^([a-z]+) (\d{1,2}),? (\d{4}),? (?:at )?(\d{1,2}):(\d\d)(?:\s*([ap]m))?$/i.exec(value);
  const eu = !iso && !ll && /^(\d{1,2}) ([a-z]+) (\d{4}),? (\d{1,2}):(\d\d)(?:\s*([ap]m))?$/i.exec(value);
  const cn = !iso && !ll && !eu && /^(\d{4})年(\d{1,2})月(\d{1,2})日\s*(上午|下午)?(\d{1,2}):(\d\d)$/.exec(value);
  const parts = iso || ll || eu || cn;
  if (!parts) return null;
  const word = (ll?.[1] ?? eu?.[2])?.toLowerCase();
  const y = Number(word ? parts[3] : parts[1]);
  const m = word ? months.findIndex(s => [s.toLowerCase(), s.slice(0, 3).toLowerCase()].includes(word)) + 1 : +parts[2];
  const d = Number(ll ? ll[2] : eu ? eu[1] : parts[3]);
  let h = Number(cn ? cn[5] : parts[4] ?? 0);
  const min = Number(cn ? cn[6] : parts[5] ?? 0);
  const sec = Number(iso?.[6] ?? 0);
  const ampm = cn?.[4] ?? ll?.[6] ?? eu?.[6];
  if (ampm) {
    if (h < 1 || h > 12) return null;
    h = h % 12 + (/pm|下午/i.test(ampm) ? 12 : 0);
  }
  if (m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate()
    || h > 23 || min > 59 || sec > 59) return null;
  if (iso?.[8]) return Date.parse(value.replace(" ", "T"));
  const date = new Date(y, m - 1, d, h, min, sec, Number((iso?.[7] ?? "").padEnd(3, "0").slice(0, 3)));
  return date.getHours() === h && date.getDate() === d ? date.getTime() : null;
}

export function parseVerifiedTimestamp(raw) {
  const value = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : raw;
  const ms = typeof value === "string"
    ? (/^\d{13}$/.test(value) ? Number(value) : parseCalendar(value)) : value;
  return Number.isSafeInteger(ms) && ms >= lower && ms <= Date.now() + 86400000 ? ms : null;
}

export function extractFloorSig(msg, floorIndex) {
  if (!msg || (msg.is_system && msg.extra?.storyJournalHidden !== true)) return null;
  const speakerName = typeof msg.name === "string" ? msg.name.trim() : "";
  if (!speakerName || /^(0|unknown)$/i.test(speakerName)) return null;
  const isUser = msg.is_user === true;
  const speakerKey = (isUser ? "u:" : "c:") + speakerName;
  const id = msg.extra?.storyJournalId;
  const sjId = typeof id === "string" ? id.trim() || null : null;
  const body = msg.mes;
  const visible = typeof body === "string" ? body.replace(/<think\b[^>]*>[\s\S]*?(?:<\/think\s*>|$)/gi, "") : "";
  const cleaned = visible.replace(/\s+/gu, "");
  let visibleChars = 0;
  if (segmenter) {
    for (const _ of segmenter.segment(cleaned)) visibleChars++;
  } else visibleChars = Array.from(cleaned).length;
  const media = buildMediaFingerprint(msg.extra);
  const contentHash = sha256Fallback(media + ":" + visible);
  return { sjId, speakerKey, contentHash, shortText: visibleChars <= 4,
    tsMs: parseVerifiedTimestamp(msg.send_date), visibleChars, floorIndex, isUser, speakerName };
}

function ordered(branches) {
  const pending = [...branches].sort((a, b) => b.floors.length - a.floors.length);
  const ids = new Set(pending.map(b => b.id));
  const result = [];
  while (pending.length) {
    const i = pending.findIndex(b => !ids.has(b.header?.main_chat));
    const [branch] = pending.splice(Math.max(0, i), 1);
    ids.delete(branch.id);
    result.push(branch);
  }
  return result;
}

const same = (a, b) => a.speakerKey === b.speakerKey && a.contentHash === b.contentHash;
function matches(a, b) {
  if (!a || !b || !same(a, b)) return false;
  if (a.sjId) return a.sjId === b.sjId;
  return a.tsMs == null || b.tsMs == null || Math.abs(a.tsMs - b.tsMs) <= 2000;
}

// Radix edges are runs of canonical nodes. Only forks allocate extra edges.
function choices(cursor) {
  const { path, i } = cursor;
  const forks = path.forks.get(i) ?? [];
  return i < path.nodes.length ? [cursor, ...forks] : forks;
}
const at = c => c.path.nodes[c.i];
const next = c => c.path.join ?? { path: c.path, i: c.i + 1 };
function confirms(cursor, floors, index, long = 0) {
  if (index === floors.length) return long >= 2;
  const sig = floors[index];
  return choices(cursor).some(c => matches(sig, at(c)) &&
    confirms(next(c), floors, index + 1, long + Number(!sig.shortText)));
}

function append(cursor, join = null) {
  const edge = { nodes: [], forks: new Map(), join };
  const forks = cursor.path.forks;
  if (!forks.has(cursor.i)) forks.set(cursor.i, []);
  forks.get(cursor.i).push({ path: edge, i: 0 });
  return edge;
}

// The runner drains this iterator in batches. Inputs contain signatures only.
export function* scanBranches(branches, { onSuspectedDuplicate, onFloor } = {}) {
  const root = { path: { nodes: [], forks: new Map() }, i: 0 };
  const ids = new Map(), unique = [], suspectedDuplicates = [];
  for (const { id, floors } of ordered(branches)) {
    let cursor = root, tail = null;
    for (let i = 0; i < floors.length; i++) {
      const sig = floors[i];
      const variants = ids.get(sig.sjId) ?? [];
      let node = variants.find(n => same(n, sig));
      let reason = !node && variants.length
        ? (variants.some(n => n.speakerKey === sig.speakerKey) ? "edited_same_id" : "speaker_mismatch") : null;
      let edit;
      if (!tail) {
        const candidates = choices(cursor);
        const hit = candidates.find(c => matches(sig, at(c)));
        if (hit) {
          node ??= at(hit);
          cursor = next(hit);
        } else {
          const target = i + 3 < floors.length && candidates.find(c =>
            confirms(next(c), floors.slice(i + 1, i + 4), 0));
          if (target) {
            edit = append(cursor, next(target));
            cursor = next(target);
            reason ??= "single_edit";
          } else tail = append(cursor);
        }
      }
      if (reason) {
        const event = { branchId: id, floorIndex: sig.floorIndex, reason };
        suspectedDuplicates.push(event);
        onSuspectedDuplicate?.(event);
      }
      const fresh = !node;
      if (fresh) {
        node = { ...sig, branchRanges: [] };
        unique.push(node);
        if (sig.sjId) {
          variants.push(node);
          ids.set(sig.sjId, variants);
        }
      }
      (edit ?? tail)?.nodes.push(node);
      node.branchRanges.push({ branchId: id, start: sig.floorIndex, end: sig.floorIndex });
      onFloor?.(node, fresh, id, sig.floorIndex);
      yield;
    }
  }
  return { unique, totalFloors: unique.length, suspectedDuplicates };
}

export function dedupeBranches(branches, options = {}) {
  const scan = scanBranches(branches, options);
  let step;
  do { step = scan.next(); } while (!step.done);
  return step.value;
}
