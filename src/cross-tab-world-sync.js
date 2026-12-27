export async function fetchServerWorldInfo(name, c, check = () => {}) {
  const response = await fetch("/api/worldinfo/get", {
    method: "POST",
    cache: "no-store",
    headers: c.getRequestHeaders(),
    body: JSON.stringify({ name }),
  });
  check();
  if (!response.ok) throw Error("世界书不可读取：" + response.status);
  const book = await response.json();
  check();
  return book;
}

// Only send invalidations. No entries, prompts or credentials cross the channel.
export function createCrossTabWorldCoordinator({ tabId, postMessage, fetchServerWorldInfo }) {
  const stale = new Map();
  function handleMessage(msg) {
    if (msg?.type !== "sj_wi_delta" || !msg.tabId || msg.tabId === tabId ||
        typeof msg.worldName !== "string" || !msg.worldName.trim()) return false;
    stale.set(msg.worldName, Symbol());
    return true;
  }
  function broadcastDelta(worldName) {
    const msg = { type: "sj_wi_delta", tabId, worldName };
    postMessage?.(msg);
    return msg;
  }
  async function loadFreshBaselineForWrite(name, local, readServer) {
    const generation = stale.get(name);
    const book = generation ? await (fetchServerWorldInfo ?? readServer)(name)
      : typeof local === "function" ? await local(name) : local;
    if (!book?.entries || typeof book.entries !== "object" || Array.isArray(book.entries))
      throw Error("世界书基线无效");
    if (generation !== stale.get(name)) throw Error("读取期间其他页签更新了世界书");
    stale.delete(name);
    return { book, source: generation ? "server_revalidated" : "local" };
  }
  return { broadcastDelta, handleMessage, isWorldStale: name => stale.has(name), loadFreshBaselineForWrite };
}
