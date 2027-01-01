import { summaryEnvelope, classifyParseOutcome, stripReasoningBlocksLinear } from "./summary-parser-v2.js";

export const stripReasoningBlocks = stripReasoningBlocksLinear;

function statusOf(err) {
  return Number(err?.status ?? err?.response?.status ?? err?.statusCode ?? err?.httpStatus ?? err?.code);
}

export function classifySummaryError(err) {
  const result = (code, retryable, downgradeBatch) => ({ code, retryable, downgradeBatch });
  if (err?.code === "ABORTED") return { ...result("ABORTED", false, false), uncertain: false };
  if (err?.code === "TIMEOUT_CLIENT" || err?.name === "TimeoutError")
    return { ...result("TIMEOUT_CLIENT", false, false), uncertain: true };
  if (err?.code === "TIMEOUT_GATEWAY" || [408,504,524].includes(statusOf(err)))
    return { ...result("TIMEOUT_GATEWAY", false, false), uncertain: true };
  if (err?.name === "AbortError" || err?.isCancelled || err?.code === "ABORT_ERR")
    return Object.defineProperty(result("ABORTED", false, false), "uncertain", { value: false }); // legacy enumerable shape
  if (err?.code === "REASONING_EXHAUSTED_FINAL") return result(err.code, false, false);
  if (err?.code === "REASONING_EXHAUSTED" || err?.message === "REASONING_EXHAUSTED")
    return { ...result("REASONING_EXHAUSTED", true, true), suggestBumpMaxTokens: true };

  const status = statusOf(err);
  const message = [err?.name, err?.message, typeof err === "string" ? err : ""].join(" ");
  if (status === 401 || status === 403 || /\b(401|403|unauthorized|forbidden|secret[-_ ]id)\b/i.test(message))
    return result("AUTH_OR_SECRET_MISMATCH", false, false);
  if (err?.code === "INVALID_CONFIG" || err?.customConnection === null || err?.custom_connection === null ||
      (/custom_?connection/i.test(message) && /null|undefined|missing|not (?:set|found|configured|defined|available)|required|absent|does not exist|缺失|为空|未配置/i.test(message)))
    return result("INVALID_CONFIG", false, false);
  if (status === 429 || /\b429\b|rate[ _-]?limit|too many requests/i.test(message))
    return result("RATE_LIMITED", true, true);
  if (/failed to fetch|network ?error|\bCORS\b/i.test(message))
    return result("NETWORK_OR_CORS", true, false);
  return result("UPSTREAM_ERROR", true, true);
}

function dispatch({
  ctx, profileId, useProfile, systemPrompt, userPrompt, maxTokens = 1200,
}, signal, payload) {
  const cancel = signal ? { signal } : {};
  if (Object.keys(payload).length) cancel.overridePayload = payload;
  let pending;
  if (useProfile || profileId) {
    const service = ctx?.ConnectionManagerRequestService;
    if (typeof profileId !== "string" || !profileId.trim() || typeof service?.sendRequest !== "function")
      throw Object.assign(Error("独立连接配置不可用"), { code: "INVALID_CONFIG" });
    pending = service.sendRequest(profileId, [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ], maxTokens, {
      stream: false, extractData: true, includePreset: false, includeInstruct: false, ...cancel,
    });
  } else {
    if (typeof ctx?.generateRaw !== "function")
      throw Object.assign(Error("缺少隔离请求通道"), { code: "NO_CHANNEL" });
    pending = ctx.generateRaw({
      prompt: userPrompt, systemPrompt, quietToLoud: false, stream: false,
      instructOverride: true, responseLength: maxTokens, trimNames: false, ...cancel,
    });
  }
  return pending;
}

function readSummary(response, maxTokens) {
  const visible = summaryEnvelope(response);
  const { text } = visible;
  if (classifyParseOutcome(response, visible) === "REASONING_EXHAUSTED") {
    throw Object.assign(Error("思考耗尽输出预算"), {
      code: "REASONING_EXHAUSTED",
      suggestedMaxTokens: Math.min(4096, Math.max(2048, Math.round(maxTokens * 2))),
    });
  }
  return text;
}

const capabilities = new Map();
const formats = ["off", "json_object", "json_schema"];
const defaultSchema = { name: "summary", schema: { type: "object",
  properties: { summary: { type: "string" } }, required: ["summary"] } };

function payloadFor(options, caps) {
  const { structuredOutputMode = "off", reasoningEffortOverride = "inherit" } = options;
  const payload = {};
  const level = Math.min(formats.indexOf(structuredOutputMode), caps.level);
  if (level === 2) payload.response_format = { type: formats[level], json_schema: options.jsonSchema ?? defaultSchema };
  if (level === 1) payload.response_format = { type: formats[level] };
  if (caps.allowReasoningOverride && reasoningEffortOverride && reasoningEffortOverride !== "inherit")
    payload.reasoning_effort = reasoningEffortOverride;
  return payload;
}

function downgrade(err, sent, caps) {
  const status = statusOf(err);
  if (![400, 422].includes(status) || err.executed || err.uncertain) return false;
  const data = err.response?.data ?? err.data ?? err.body ?? err.response;
  const message = [err, err.error, data, data?.error, data?.error?.error].map(x =>
    typeof x === "string" ? x : [x?.message, x?.param, x?.code, x?.type].join(" ")).join(" ");
  if (/context_length_exceeded|maximum context length/i.test(message) ||
      !/unsupported|not[_ ](?:supported|allowed|permitted)|does not support|unknown[_ ](?:parameter|argument|field)|unrecognized|不支持/i.test(message))
    return false;
  if (sent.reasoning_effort && /reasoning_effort/i.test(message) && caps.allowReasoningOverride) {
    caps.allowReasoningOverride = false;
    return true;
  }
  const level = formats.indexOf(sent.response_format?.type);
  if (level > 0 && (/response_format/i.test(message) || message.toLowerCase().includes(formats[level])) && caps.level >= level) {
    caps.level = level - 1;
    return true;
  }
  return false;
}

function failure(code) {
  return Object.assign(Error(code === "ABORTED" ? "已取消" : "摘要请求超时"), {
    code, uncertain: code !== "ABORTED", isCancelled: code === "ABORTED",
  });
}

async function guarded(options, payload) {
  const { userSignal = options.signal, timeoutMs = 90000, wrapPromise } = options;
  if (userSignal?.aborted) throw failure("ABORTED");
  // Legacy callers own the signal and require the original transport promise.
  const legacy = options.signal && !options.userSignal && options.timeoutMs == null;
  const controller = !legacy && typeof AbortController === "function" ? new AbortController() : null;
  let timer, cancelTimer, abort;
  const stop = new Promise((_, reject) => {
    abort = () => {
      // Give the host wrapper's own timeout error precedence over its synthetic abort.
      if (legacy && wrapPromise) cancelTimer = setTimeout(() => reject(failure("ABORTED")), 0);
      else reject(failure("ABORTED"));
      controller?.abort();
    };
    userSignal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => {
      reject(failure(userSignal?.aborted ? "ABORTED" : "TIMEOUT_CLIENT"));
      controller?.abort();
    }, timeoutMs);
  });
  try {
    const pending = Promise.resolve(dispatch(options, controller?.signal ?? userSignal, payload));
    const response = await Promise.race([wrapPromise ? wrapPromise(pending) : pending, stop]);
    if (userSignal?.aborted) throw failure("ABORTED");
    if (statusOf(response) >= 400) throw Object.assign(Error(response.message ?? response.statusText ?? "HTTP " + statusOf(response)), { response, status: statusOf(response) });
    return response;
  } catch (err) {
    if (legacy && wrapPromise && /摘要请求超时/.test(err?.message))
      throw Object.assign(err, { code: "TIMEOUT_CLIENT", uncertain: true });
    if (userSignal?.aborted) throw failure("ABORTED");
    throw err;
  } finally {
    clearTimeout(timer);
    clearTimeout(cancelTimer);
    userSignal?.removeEventListener("abort", abort);
  }
}

// Returns visible text. Only a rejected preflight can spend the one immediate replay.
export async function sendSummaryRequest(options) {
  const key = JSON.stringify([options.profileId ?? "", options.modelId ?? ""]);
  const caps = capabilities.get(key) ?? { level: 2, allowReasoningOverride: true };
  capabilities.set(key, caps);
  for (let attempt = 0; ; attempt++) {
    const sent = payloadFor(options, caps);
    try {
      const response = await guarded(options, sent);
      return readSummary(response, options.maxTokens ?? 1200);
    } catch (cause) {
      const err = cause instanceof Error ? cause : Object.assign(Error(cause?.message ?? String(cause)),
        typeof cause === "object" ? cause : {});
      const info = classifySummaryError(err);
      if (info.uncertain || info.code === "ABORTED")
        throw Object.assign(failure(info.code), { cause, status: statusOf(err), summaryError: info });
      if (downgrade(err, sent, caps) && !attempt && statusOf(err) === 400) continue;
      throw err;
    }
  }
}

export const requestIsolatedSummary = sendSummaryRequest;
