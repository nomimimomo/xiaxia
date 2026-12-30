// Track nesting so an inner closing tag cannot expose the outer reasoning.
export function stripReasoningBlocks(rawText) {
  const raw = typeof rawText === "string" ? rawText : "";
  const stack = [];
  const visible = [];
  let cursor = 0, hadReasoning = false;
  for (const tag of raw.matchAll(/<(\/?)\s*(think(?:ing)?|milktea)(?=[\s>]|$)[^>]*(?:>|$)/gi)) {
    const name = tag[2].toLowerCase();
    hadReasoning = true;
    if (!stack.length) visible.push(raw.slice(cursor, tag.index));
    if (!tag[1]) stack.push(name);
    else if (stack.at(-1) === name) stack.pop();
    else if (!stack.length) visible.length = 0; // orphan close: discard ambiguous prefix
    cursor = tag.index + tag[0].length;
  }
  if (!stack.length) visible.push(raw.slice(cursor));
  return { text: visible.join("").trim(), hadReasoning, unclosedReasoning: stack.length > 0 };
}

export function classifySummaryError(err) {
  const result = (code, retryable, downgradeBatch) => ({ code, retryable, downgradeBatch });
  if (err?.name === "AbortError" || err?.isCancelled || err?.code === "ABORT_ERR")
    return result("ABORTED", false, false);
  if (err?.code === "REASONING_EXHAUSTED" || err?.message === "REASONING_EXHAUSTED")
    return { ...result("REASONING_EXHAUSTED", true, true), suggestBumpMaxTokens: true };

  const status = Number(err?.status ?? err?.response?.status ?? err?.statusCode ?? err?.httpStatus ?? err?.code);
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

function visibleContent(value, state) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(item => visibleContent(item, state)).join("");
  if (!value || typeof value !== "object") return "";
  if (value.thought === true || /^(reasoning|thinking|reasoning_text)$/i.test(value.type)) {
    state.stripped = true;
    return "";
  }
  return visibleContent(value.text ?? value.content ?? value.parts ?? "", state);
}

export async function requestIsolatedSummary({
  ctx, profileId, useProfile, systemPrompt, userPrompt, maxTokens = 1200, signal, wrapPromise,
}) {
  const cancel = signal ? { signal } : {};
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
  const response = await (wrapPromise ? wrapPromise(Promise.resolve(pending)) : pending);
  const raw = response?.response?.data ?? response?.data ?? response?.response ?? response;
  const choice = raw?.choices?.[0];
  const state = { stripped: false };
  const body = visibleContent(raw?.candidates?.[0]?.content ?? choice?.message?.content ?? choice?.text ?? raw, state);
  const { text } = stripReasoningBlocks(body);
  if (!text && (body || state.stripped || raw?.reasoning || raw?.reasoning_content || choice?.message?.reasoning_content)) {
    throw Object.assign(Error("思考耗尽输出预算"), {
      code: "REASONING_EXHAUSTED",
      suggestedMaxTokens: Math.min(4096, Math.max(2048, Math.round(maxTokens * 2))),
    });
  }
  return text;
}
