import { createCrossTabWorldCoordinator } from "./cross-tab-world-sync.js";
import { randomId, sha256Fallback } from "./crypto.js";

export const LOCK_PREFIX = "sj:v1:lock:";
export const LEASE_PREFIX = "sj:v1:lease:";
export const SYNC_CHANNEL = "sj:v1:sync";
export const SYNC_PING_KEY = "sj:v1:sync:ping";

export const DEFAULT_ACQUIRE_TIMEOUT_MS = 8000;
export const DEFAULT_HOLD_TIMEOUT_MS = 20000;
export const DEFAULT_LEASE_TTL_MS = 12000;
export const DEFAULT_RENEW_INTERVAL_MS = 4000;
export const DEFAULT_VERIFY_DELAY_MS = 20;
export const DEFAULT_RETRY_DELAY_MS = 30;

let fallbackCounter = 0;

function createToken() {
  try {
    return randomId();
  } catch {
    fallbackCounter += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return `sj-${Date.now().toString(36)}-${fallbackCounter.toString(36)}-${rand}`;
  }
}

function makeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function safeGetStorage(win) {
  try {
    return win?.localStorage ?? null;
  } catch {
    return null;
  }
}

function resolveLockName(chatKey) {
  const key = String(chatKey ?? "").trim();
  if (!key) throw makeError("INVALID_LOCK_KEY", "锁键不能为空");
  return key.startsWith(LOCK_PREFIX) ? key : `${LOCK_PREFIX}${key}`;
}

function resolveLeaseKey(lockName) {
  const suffix = lockName.startsWith(LOCK_PREFIX)
    ? lockName.slice(LOCK_PREFIX.length)
    : lockName;
  return `${LEASE_PREFIX}${suffix}`;
}

/**
 * 归一化聊天归属与存档标识，生成不含原始敏感字符的稳定锁键。
 * @param {string} owner
 * @param {string} bookId
 * @returns {string}
 */
export function normalizeChatLockKey(owner, bookId) {
  const normOwner = String(owner ?? "").trim();
  const normBookId = String(bookId ?? "").trim();
  const canonical = JSON.stringify([normOwner, normBookId]);
  const hash = sha256Fallback(canonical).slice(0, 32);
  return `${LOCK_PREFIX}${hash}`;
}

/**
 * 创建跨页签互斥锁与版本广播协调器。
 * 零外部依赖，支持无 DOM / 无浏览器全局的 Node 注入测试。
 */
export function createCrossTabCoordinator(options = {}) {
  const win =
    "win" in options
      ? options.win
      : typeof globalThis.window !== "undefined" &&
          typeof globalThis.window?.addEventListener === "function"
        ? globalThis.window
        : null;
  const locks =
    "locks" in options
      ? options.locks
      : win?.isSecureContext !== false && typeof win?.navigator?.locks?.request === "function"
        ? win.navigator.locks
        : null;
  const storage =
    "storage" in options ? options.storage : safeGetStorage(win);
  const BroadcastChannelCtor =
    "BroadcastChannel" in options
      ? options.BroadcastChannel
      : (win?.BroadcastChannel ?? null);

  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const setTimer =
    typeof options.setTimeout === "function"
      ? options.setTimeout
      : (fn, ms) => globalThis.setTimeout(fn, ms);
  const clearTimer =
    typeof options.clearTimeout === "function"
      ? options.clearTimeout
      : (id) => globalThis.clearTimeout(id);

  const tabId = options.tabId || createToken();
  let fencingToken = 0;

  function getRuntimeMode() {
    const lockMode = typeof locks?.request === "function" ? "web_locks"
      : storage ? "storage_lease" : "memory_only";
    return { lockMode, fencingToken };
  }

  const defaultAcquireTimeoutMs =
    options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
  const defaultHoldTimeoutMs =
    options.holdTimeoutMs ?? DEFAULT_HOLD_TIMEOUT_MS;
  const defaultTtlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
  const defaultRenewIntervalMs =
    options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS;
  const defaultVerifyDelayMs =
    options.verifyDelayMs ?? DEFAULT_VERIFY_DELAY_MS;
  const defaultRetryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  let onRemoteStale =
    typeof options.onRemoteStale === "function" ? options.onRemoteStale : null;
  let onPageShow =
    typeof options.onPageShow === "function" ? options.onPageShow : null;
  let getLocalSha256 =
    typeof options.getLocalSha256 === "function"
      ? options.getLocalSha256
      : null;
  let getActiveChatKey =
    typeof options.getActiveChatKey === "function"
      ? options.getActiveChatKey
      : null;

  let activeChatKey = options.activeChatKey ?? null;
  let destroyed = false;

  // 同页签不可重入集合（存规范化后的 lockName）
  const activeLockKeys = new Set();
  // 按 lockName 跟踪的切聊世代号
  const chatGenerations = new Map();
  // 按 lockName 跟踪的等锁排队 AbortController 集合
  const pendingAcquires = new Map();
  // 本页签在降级路径下当前持有的租约：leaseKey -> { token, lockName, renewTimer }
  const heldLeases = new Map();
  // 本地已确认的 sha256 缓存：chatKey -> sha256
  const localShaByChat = new Map();
  // 极端无 locks 且无 storage 时的同实例内存队列：lockName -> Promise
  const memoryChains = new Map();
  // 跟踪活跃定时器，便于 destroy() 统一清理
  const trackedTimers = new Set();

  function scheduleTimer(fn, ms) {
    let id;
    id = setTimer(() => {
      trackedTimers.delete(id);
      fn();
    }, ms);
    trackedTimers.add(id);
    return id;
  }

  function cancelTimer(id) {
    if (id == null) return;
    trackedTimers.delete(id);
    clearTimer(id);
  }

  function sleepAbortable(ms, signal) {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? makeError("LOCK_ABORTED", "等锁已中止"),
      );
    }
    return new Promise((resolve, reject) => {
      let timerId = null;
      const onAbort = () => {
        cancelTimer(timerId);
        reject(signal.reason ?? makeError("LOCK_ABORTED", "等锁已中止"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      timerId = scheduleTimer(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
    });
  }

  function readLease(leaseKey) {
    if (!storage) return null;
    try {
      const raw = storage.getItem(leaseKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.tabId !== "string" ||
        typeof parsed.token !== "string" ||
        typeof parsed.expiresAt !== "number"
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function writeLease(leaseKey, lease) {
    if (!storage) return false;
    try {
      storage.setItem(leaseKey, JSON.stringify(lease));
      return true;
    } catch {
      return false;
    }
  }

  function releaseLeaseIfOwned(leaseKey, token) {
    const entry = heldLeases.get(leaseKey);
    if (entry && (!token || entry.token === token)) {
      if (entry.renewTimer != null) cancelTimer(entry.renewTimer);
      heldLeases.delete(leaseKey);
    }
    if (!storage) return;
    const current = readLease(leaseKey);
    if (current && current.tabId === tabId && (!token || current.token === token)) {
      try {
        storage.removeItem(leaseKey);
      } catch {
        // 忽略存储移除异常
      }
    }
  }

  function releaseAllHeldLeases() {
    for (const [leaseKey, entry] of Array.from(heldLeases.entries())) {
      releaseLeaseIfOwned(leaseKey, entry.token);
    }
  }

  function getChatGeneration(chatKey) {
    const lockName = resolveLockName(chatKey);
    return chatGenerations.get(lockName) ?? 0;
  }

  function registerPending(lockName, controller) {
    let bucket = pendingAcquires.get(lockName);
    if (!bucket) {
      bucket = new Set();
      pendingAcquires.set(lockName, bucket);
    }
    bucket.add(controller);
  }

  function unregisterPending(lockName, controller) {
    const bucket = pendingAcquires.get(lockName);
    if (!bucket) return;
    bucket.delete(controller);
    if (bucket.size === 0) pendingAcquires.delete(lockName);
  }

  function abortPending(chatKey, reason = "aborted") {
    if (chatKey != null) {
      const lockName = resolveLockName(chatKey);
      const bucket = pendingAcquires.get(lockName);
      if (!bucket) return 0;
      let count = 0;
      for (const controller of Array.from(bucket)) {
        if (!controller.signal.aborted) {
          controller.abort(
            makeError("LOCK_ABORTED", `等锁已中止（${reason}）`, {
              reason,
              chatKey: lockName,
            }),
          );
          count += 1;
        }
      }
      pendingAcquires.delete(lockName);
      return count;
    }
    let total = 0;
    for (const [lockName, bucket] of Array.from(pendingAcquires.entries())) {
      for (const controller of Array.from(bucket)) {
        if (!controller.signal.aborted) {
          controller.abort(
            makeError("LOCK_ABORTED", `等锁已中止（${reason}）`, {
              reason,
              chatKey: lockName,
            }),
          );
          total += 1;
        }
      }
      pendingAcquires.delete(lockName);
    }
    return total;
  }

  function bumpChatGeneration(chatKey) {
    const lockName = resolveLockName(chatKey);
    const next = (chatGenerations.get(lockName) ?? 0) + 1;
    chatGenerations.set(lockName, next);
    abortPending(lockName, "chat_switched");
    return next;
  }

  async function runCriticalSection(lockName, expectedGen, fn, holdTimeoutMs, onSkipped, extra = null) {
    if (destroyed || (chatGenerations.get(lockName) ?? 0) !== expectedGen) {
      onSkipped?.({ chatKey: lockName, expectedGen, currentGen: chatGenerations.get(lockName) ?? 0 });
      return undefined;
    }
    if (activeLockKeys.has(lockName)) {
      throw makeError("LOCK_REENTRANT", `同页签禁止重入锁：${lockName}`, {
        chatKey: lockName,
      });
    }

    activeLockKeys.add(lockName);
    const holdController = new AbortController();
    let holdTimer = null;

    const ensureAlive = () => {
      if (!holdController.signal.aborted && extra?.isLeaseAlive && !extra.isLeaseAlive()) {
        holdController.abort(
          makeError("LOCK_LEASE_LOST", "租约已过期或已被其他页签接管", {
            chatKey: lockName,
            fencingToken: extra.fencingToken,
          }),
        );
      }
    };
    const liveSignal = extra?.isLeaseAlive
      ? new Proxy(holdController.signal, {
          get(target, prop) {
            if (prop === "aborted" || prop === "reason" || prop === "throwIfAborted") ensureAlive();
            const val = Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
          },
        })
      : holdController.signal;

    try {
      const fnPromise = Promise.resolve().then(() =>
        fn({
          chatKey: lockName,
          tabId,
          generation: expectedGen,
          signal: liveSignal,
          ...(extra?.fencingToken !== undefined ? { fencingToken: extra.fencingToken } : {}),
          ...(extra?.isLeaseAlive ? { isOwned: extra.isLeaseAlive } : {}),
        }),
      );
      // 防止看门狗提前 reject 后，原任务迟到的异常变成未处理 rejection
      fnPromise.catch(() => {});

      if (!(holdTimeoutMs > 0 && Number.isFinite(holdTimeoutMs))) {
        return await fnPromise;
      }

      const timeoutPromise = new Promise((_, reject) => {
        holdTimer = scheduleTimer(() => {
          const err = makeError(
            "LOCK_HOLD_TIMEOUT",
            `持锁执行超过 ${holdTimeoutMs}ms，已强制释放锁`,
            { chatKey: lockName, holdTimeoutMs },
          );
          if (!holdController.signal.aborted) holdController.abort(err);
          reject(err);
        }, holdTimeoutMs);
      });

      return await Promise.race([fnPromise, timeoutPromise]);
    } finally {
      cancelTimer(holdTimer);
      activeLockKeys.delete(lockName);
    }
  }

  async function acquireWithWebLocks(
    lockName,
    acquireController,
    clearAcquireWait,
    expectedGen,
    fn,
    holdTimeoutMs,
    onSkipped,
  ) {
    try {
      // 严禁使用 steal: true，排队等待并尊重 signal 中止
      return await locks.request(
        lockName,
        { mode: "exclusive", signal: acquireController.signal },
        async () => {
          clearAcquireWait();
          return await runCriticalSection(
            lockName,
            expectedGen,
            fn,
            holdTimeoutMs,
            onSkipped,
          );
        },
      );
    } catch (err) {
      if (acquireController.signal.aborted && acquireController.signal.reason) {
        throw acquireController.signal.reason;
      }
      throw err;
    }
  }

  async function acquireWithStorageLease(
    lockName,
    acquireController,
    clearAcquireWait,
    expectedGen,
    fn,
    lockOptions,
  ) {
    const leaseKey = resolveLeaseKey(lockName);
    const ttlMs = lockOptions.ttlMs ?? defaultTtlMs;
    const renewIntervalMs = lockOptions.renewIntervalMs ?? defaultRenewIntervalMs;
    const verifyDelayMs = lockOptions.verifyDelayMs ?? defaultVerifyDelayMs;
    const retryDelayMs = lockOptions.retryDelayMs ?? defaultRetryDelayMs;
    const holdTimeoutMs = lockOptions.holdTimeoutMs ?? defaultHoldTimeoutMs;
    const op = lockOptions.op || "commit";

    let acquiredToken = null;
    let acquiredFence;
    let leaseExpiresAt = 0;
    // Release removes the lease. Keep the high-water mark separately for the next tab.
    const fenceKey = "sj:v1:fence:" + lockName.slice(LOCK_PREFIX.length);

    while (!acquiredToken) {
      if (destroyed) {
        throw makeError("COORDINATOR_DESTROYED", "跨页签协调器已销毁");
      }
      if (acquireController.signal.aborted) {
        throw (
          acquireController.signal.reason ??
          makeError("LOCK_ABORTED", "等锁已中止")
        );
      }

      const current = readLease(leaseKey);
      const ts = now();
      const canClaim =
        !current ||
        current.expiresAt <= ts ||
        (current.tabId === tabId && !activeLockKeys.has(lockName));

      if (canClaim) {
        const token = createToken();
        let previous = 0;
        try { previous = Number(storage.getItem(fenceKey)); } catch { /* best effort */ }
        const valid = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
        const next = Math.max(fencingToken, valid(previous), valid(current?.fencingToken)) + 1;
        if (!Number.isSafeInteger(next)) throw makeError("LOCK_FENCE_OVERFLOW", "租约序号超限");
        const lease = { tabId, token, expiresAt: ts + ttlMs, op, fencingToken: next };
        if (writeLease(leaseKey, lease)) {
          fencingToken = next;
          try { storage.setItem(fenceKey, String(next)); } catch { /* lease still usable */ }
          try {
            await sleepAbortable(verifyDelayMs, acquireController.signal);
          } catch (abortErr) {
            // 等待验证期间被中止：若租约仍归属本 token，立即清理避免残留
            releaseLeaseIfOwned(leaseKey, token);
            throw abortErr;
          }
          const verified = readLease(leaseKey);
          if (
            verified &&
            verified.tabId === tabId &&
            verified.token === token &&
            verified.expiresAt > now()
          ) {
            acquiredToken = token;
            acquiredFence = next;
            leaseExpiresAt = verified.expiresAt;
            break;
          }
        }
      }

      await sleepAbortable(retryDelayMs, acquireController.signal);
    }

    clearAcquireWait();

    const leaseEntry = { token: acquiredToken, lockName, renewTimer: null };
    heldLeases.set(leaseKey, leaseEntry);

    const scheduleRenew = () => {
      if (destroyed || !heldLeases.has(leaseKey)) return;
      leaseEntry.renewTimer = scheduleTimer(() => {
        if (destroyed) return;
        const current = readLease(leaseKey);
        if (current && current.tabId === tabId && current.token === acquiredToken) {
          const renewedExpiresAt = now() + ttlMs;
          if (writeLease(leaseKey, {
            tabId,
            token: acquiredToken,
            fencingToken: acquiredFence,
            expiresAt: renewedExpiresAt,
            op,
          })) {
            leaseExpiresAt = renewedExpiresAt;
          }
          scheduleRenew();
        }
      }, renewIntervalMs);
    };

    if (renewIntervalMs > 0 && Number.isFinite(renewIntervalMs)) {
      scheduleRenew();
    }

    const isLeaseAlive = () => {
      const currentTs = now();
      if (destroyed || currentTs >= leaseExpiresAt) return false;
      const cur = readLease(leaseKey);
      return !!(cur && cur.tabId === tabId && cur.token === acquiredToken && cur.expiresAt > currentTs);
    };

    try {
      return await runCriticalSection(
        lockName,
        expectedGen,
        fn,
        holdTimeoutMs,
        lockOptions.onSkipped,
        { isLeaseAlive, fencingToken: acquiredFence },
      );
    } finally {
      releaseLeaseIfOwned(leaseKey, acquiredToken);
    }
  }

  async function acquireWithMemoryQueue(
    lockName,
    acquireController,
    clearAcquireWait,
    expectedGen,
    fn,
    holdTimeoutMs,
    onSkipped,
  ) {
    const prev = memoryChains.get(lockName) ?? Promise.resolve();
    let releaseSelf;
    const selfGate = new Promise((resolve) => {
      releaseSelf = resolve;
    });
    const tail = prev.then(() => selfGate);
    memoryChains.set(lockName, tail);

    try {
      await new Promise((resolve, reject) => {
        if (acquireController.signal.aborted) {
          reject(
            acquireController.signal.reason ??
              makeError("LOCK_ABORTED", "等锁已中止"),
          );
          return;
        }
        const onAbort = () => {
          reject(
            acquireController.signal.reason ??
              makeError("LOCK_ABORTED", "等锁已中止"),
          );
        };
        acquireController.signal.addEventListener("abort", onAbort, {
          once: true,
        });
        prev.then(() => {
          acquireController.signal.removeEventListener("abort", onAbort);
          if (!acquireController.signal.aborted) resolve();
        });
      });

      clearAcquireWait();
      return await runCriticalSection(
        lockName,
        expectedGen,
        fn,
        holdTimeoutMs,
        onSkipped,
      );
    } finally {
      releaseSelf();
      if (memoryChains.get(lockName) === tail) {
        memoryChains.delete(lockName);
      }
    }
  }

  async function withLock(chatKey, fn, lockOptions = {}) {
    if (destroyed) {
      throw makeError("COORDINATOR_DESTROYED", "跨页签协调器已销毁");
    }
    if (typeof fn !== "function") {
      throw makeError("INVALID_CALLBACK", "withLock 需要传入回调函数");
    }

    const lockName = resolveLockName(chatKey);

    // 同页签不可重入保护
    if (activeLockKeys.has(lockName)) {
      throw makeError("LOCK_REENTRANT", `同页签禁止重入锁：${lockName}`, {
        chatKey: lockName,
      });
    }

    const expectedGen =
      lockOptions.generation ?? (chatGenerations.get(lockName) ?? 0);
    const acquireTimeoutMs =
      lockOptions.acquireTimeoutMs ?? defaultAcquireTimeoutMs;
    const holdTimeoutMs = lockOptions.holdTimeoutMs ?? defaultHoldTimeoutMs;

    const acquireController = new AbortController();
    registerPending(lockName, acquireController);

    let acquireTimer = null;
    let externalSignal = lockOptions.signal ?? null;
    const onExternalAbort = () => {
      if (!acquireController.signal.aborted) {
        acquireController.abort(
          externalSignal.reason ??
            makeError("LOCK_ABORTED", "外部信号中止了等锁", {
              chatKey: lockName,
            }),
        );
      }
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        unregisterPending(lockName, acquireController);
        throw (
          externalSignal.reason ??
          makeError("LOCK_ABORTED", "外部信号已中止", { chatKey: lockName })
        );
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    if (acquireTimeoutMs > 0 && Number.isFinite(acquireTimeoutMs)) {
      acquireTimer = scheduleTimer(() => {
        if (!acquireController.signal.aborted) {
          acquireController.abort(
            makeError(
              "LOCK_ACQUIRE_TIMEOUT",
              `等待锁超时（${acquireTimeoutMs}ms）`,
              { chatKey: lockName, acquireTimeoutMs },
            ),
          );
        }
      }, acquireTimeoutMs);
    }

    const clearAcquireWait = () => {
      cancelTimer(acquireTimer);
      acquireTimer = null;
      unregisterPending(lockName, acquireController);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
        externalSignal = null;
      }
    };

    try {
      if (typeof locks?.request === "function") {
        return await acquireWithWebLocks(
          lockName,
          acquireController,
          clearAcquireWait,
          expectedGen,
          fn,
          holdTimeoutMs,
          lockOptions.onSkipped,
        );
      }
      if (storage) {
        return await acquireWithStorageLease(
          lockName,
          acquireController,
          clearAcquireWait,
          expectedGen,
          fn,
          lockOptions,
        );
      }
      return await acquireWithMemoryQueue(
        lockName,
        acquireController,
        clearAcquireWait,
        expectedGen,
        fn,
        holdTimeoutMs,
        lockOptions.onSkipped,
      );
    } finally {
      clearAcquireWait();
    }
  }

  // --- 跨页签版本广播 ---
  const worldSync = createCrossTabWorldCoordinator({
    tabId, postMessage: postSync, fetchServerWorldInfo: options.fetchServerWorldInfo,
  });
  function handleIncomingSync(msg) {
    if (destroyed || !msg || typeof msg !== "object") return;
    if (msg.type === "sj_wi_delta") {
      if (worldSync.handleMessage(msg)) options.onWorldDelta?.(msg);
      return;
    }
    if (msg.type !== "COMMITTED") return;
    if (msg.tabId === tabId) return;

    const msgKey = msg.chatKey ? resolveLockName(msg.chatKey) : "";
    if (!msgKey) return;

    const currentActiveRaw = getActiveChatKey ? getActiveChatKey() : activeChatKey;
    const currentActive = currentActiveRaw ? resolveLockName(currentActiveRaw) : null;

    if (currentActive !== null) {
      if (msgKey !== currentActive) return;
      const localSha = getLocalSha256
        ? getLocalSha256(msgKey)
        : localShaByChat.get(msgKey);
      if (msg.sha256 !== localSha) {
        onRemoteStale?.(msg);
      }
      return;
    }

    // 未限定单一活跃聊天时，仅对本地已跟踪的同 chatKey 比对 sha256
    const hasLocal = getLocalSha256
      ? getLocalSha256(msgKey) !== undefined
      : localShaByChat.has(msgKey);
    if (!hasLocal) return;
    const localSha = getLocalSha256
      ? getLocalSha256(msgKey)
      : localShaByChat.get(msgKey);
    if (msg.sha256 !== localSha) {
      onRemoteStale?.(msg);
    }
  }

  let channel = null;
  let channelHandler = null;
  let storageSyncHandler = null;

  if (typeof BroadcastChannelCtor === "function") {
    try {
      channel = new BroadcastChannelCtor(SYNC_CHANNEL);
      channel.unref?.();
      channelHandler = (event) => handleIncomingSync(event?.data ?? event);
      if (typeof channel.addEventListener === "function") {
        channel.addEventListener("message", channelHandler);
      } else {
        channel.onmessage = channelHandler;
      }
    } catch {
      channel = null;
    }
  }

  if (!channel && typeof win?.addEventListener === "function") {
    storageSyncHandler = (event) => {
      if (!event || event.key !== SYNC_PING_KEY || !event.newValue) return;
      try {
        handleIncomingSync(JSON.parse(event.newValue));
      } catch {
        // 忽略损坏的广播载荷
      }
    };
    win.addEventListener("storage", storageSyncHandler);
  }

  function publishCommit({ chatKey, rev, sha256, kind = "save" }) {
    if (destroyed) {
      throw makeError("COORDINATOR_DESTROYED", "跨页签协调器已销毁");
    }
    const lockName = resolveLockName(chatKey);
    if (sha256 !== undefined) {
      localShaByChat.set(lockName, sha256);
    }
    const payload = {
      type: "COMMITTED",
      tabId,
      chatKey: lockName,
      rev,
      sha256,
      kind,
      ts: now(),
    };
    return postSync(payload);
  }

  function postSync(payload) {
    if (destroyed) return;
    if (channel) {
      channel.postMessage(payload);
    } else if (storage) {
      try {
        storage.setItem(
          SYNC_PING_KEY,
          JSON.stringify({ ...payload, nonce: createToken() }),
        );
      } catch {
        // 忽略存储配额等异常
      }
    }
    return payload;
  }

  // --- 生命周期：pagehide 释放租约 / pageshow(persisted) 触发远端比对 ---
  let pageHideHandler = null;
  let pageShowHandler = null;

  if (typeof win?.addEventListener === "function") {
    pageHideHandler = () => {
      releaseAllHeldLeases();
    };
    pageShowHandler = (event) => {
      if (destroyed) return;
      if (event?.persisted) {
        onPageShow?.({
          type: "PAGESHOW_PERSISTED",
          tabId,
          chatKey: getActiveChatKey ? getActiveChatKey() : activeChatKey,
          ts: now(),
          event,
        });
      }
    };
    win.addEventListener("pagehide", pageHideHandler);
    win.addEventListener("pageshow", pageShowHandler);
  }

  function setLocalSha256(chatKey, sha256) {
    const lockName = resolveLockName(chatKey);
    if (sha256 === undefined) localShaByChat.delete(lockName);
    else localShaByChat.set(lockName, sha256);
  }

  function setActiveChatKey(chatKey) {
    activeChatKey = chatKey == null ? null : resolveLockName(chatKey);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    abortPending(undefined, "destroyed");
    releaseAllHeldLeases();
    for (const id of Array.from(trackedTimers)) {
      cancelTimer(id);
    }
    if (channel) {
      if (typeof channel.removeEventListener === "function" && channelHandler) {
        channel.removeEventListener("message", channelHandler);
      } else if (channel.onmessage === channelHandler) {
        channel.onmessage = null;
      }
      try {
        channel.close?.();
      } catch {
        // 忽略关闭异常
      }
      channel = null;
      channelHandler = null;
    }
    if (typeof win?.removeEventListener === "function") {
      if (storageSyncHandler) win.removeEventListener("storage", storageSyncHandler);
      if (pageHideHandler) win.removeEventListener("pagehide", pageHideHandler);
      if (pageShowHandler) win.removeEventListener("pageshow", pageShowHandler);
    }
    storageSyncHandler = null;
    pageHideHandler = null;
    pageShowHandler = null;
    activeLockKeys.clear();
    pendingAcquires.clear();
    memoryChains.clear();
  }

  return {
    tabId,
    getRuntimeMode,
    get mode() {
      if (typeof locks?.request === "function") return "web-locks";
      if (storage) return "storage-lease";
      return "memory";
    },
    get activeLockKeys() {
      return new Set(activeLockKeys);
    },
    withLock,
    bumpChatGeneration,
    getChatGeneration,
    abortPending,
    publishCommit,
    worldSync,
    setLocalSha256,
    setActiveChatKey,
    setOnRemoteStale(fn) {
      onRemoteStale = typeof fn === "function" ? fn : null;
    },
    setOnPageShow(fn) {
      onPageShow = typeof fn === "function" ? fn : null;
    },
    destroy,
  };
}
