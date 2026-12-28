import { stableStringify } from "./prequel-bundle.js";
import { digest } from "./crypto.js";

const prefix = "[StoryJournal:Prequel] ";

export function buildWorldbookBackupEntry(bundle, ref) {
  if (!bundle?.bundleId || bundle.bundleId !== ref?.sourceKey || bundle.contentHash !== ref.contentHash)
    throw new TypeError("PREQUEL_REF_MISMATCH");
  return { disable: true, constant: false, key: [], comment: prefix + bundle.bundleId,
    content: stableStringify(bundle) };
}

// verifyHash(canonicalPayload, expectedHash) returns a digest or a boolean.
export async function planPrequelRecovery({ ref, idbBundle, worldbookEntries, verifyHash = digest,
  maxBundleBytes = 256 * 1024 }) {
  const result = (status, bundle = null) => Object.freeze({ status, mountRef: ref, bundle });
  let mismatch = false;
  async function check(value) {
    mismatch = true;
    const b = structuredClone(value);
    if (!ref?.contentHash || b?.bundleId !== ref.sourceKey || b.contentHash !== ref.contentHash ||
        b.bundleId !== "pq-" + b.contentHash || !Array.isArray(b.payload?.records)) return null;
    const json = stableStringify(b.payload);
    if (b.byteSize > maxBundleBytes || b.byteSize !== new TextEncoder().encode(json).length) return null;
    const verified = await verifyHash(json, ref.contentHash);
    return verified === true || verified === ref.contentHash ? b : null;
  }
  try {
    const candidate = await idbBundle;
    if (candidate && !(candidate instanceof Error)) {
      const b = await check(candidate);
      if (b) return result("idb_hit", b);
    }
  } catch { /* Storage may be unavailable in private browsing. */ }
  try {
    const source = await (typeof worldbookEntries === "function" ? worldbookEntries(ref) : worldbookEntries);
    const entries = source?.comment ? [source] : Array.isArray(source) ? source :
      Object.values(source?.entries ?? source ?? {});
    for (const entry of entries) {
      if (entry?.disable !== true || entry.comment !== prefix + ref?.sourceKey) continue;
      mismatch = true;
      if (typeof entry.content !== "string" || entry.content.length > maxBundleBytes + 1024) continue;
      try {
        const b = await check(JSON.parse(entry.content));
        if (b) return result("recovered_from_worldbook", b);
      } catch { /* Ignore truncated copies and check remaining matches. */ }
    }
  } catch { /* Backup access is optional and read-only. */ }
  return result(mismatch ? "hash_mismatch" : "missing_unverified");
}
