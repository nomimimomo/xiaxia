// Preserve only the text outside complete reasoning blocks and before an open tail.
export function splitModelEnvelope(raw) {
  const source = String(raw ?? "");
  const stack = [], parts = [];
  let start = 0;
  for (const match of source.matchAll(/<(\/?)(thinking|think|milktea|reasoning|analysis)\b/gi)) {
    const name = match[2].toLowerCase();
    if (match[1]) {
      if (stack.at(-1) !== name) continue;
      const end = source.indexOf(">", match.index);
      if (end < 0 || source.slice(match.index + match[0].length, end).trim()) continue;
      stack.pop();
      if (!stack.length) start = end + 1;
    } else {
      if (!stack.length) parts.push(source.slice(start, match.index));
      stack.push(name);
    }
  }
  if (!stack.length) parts.push(source.slice(start));
  const body = parts.join("").trim()
    .replace(/^(?:\x60{3,}(?:json|markdown|md|xml|text)?\s*)+/i, "");
  let end = body.length;
  while (end >= 3 && body.slice(end - 3, end) === "\x60\x60\x60") {
    end -= 3;
    while (end && /\s/.test(body[end - 1])) end--;
  }
  const text = body.slice(0, end);
  return { text, unclosed: stack.length > 0 };
}

// Scan the entire envelope so a complete object cannot mask a truncated tail.
function balancedObject(text) {
  const stack = [];
  let quoted = false, start = -1, candidate = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"' && stack.length) quoted = true;
    else if (c === "{" || c === "[") {
      if (!stack.length && c === "{") start = i;
      stack.push(c === "{" ? "}" : "]");
    } else if (c === "}" || c === "]") {
      if (stack.pop() !== c) return null;
      if (!stack.length && c === "}") {
        if (candidate) return null;
        candidate = text.slice(start, i + 1);
      }
    }
  }
  return stack.length ? null : candidate;
}

function repairPunctuation(text) {
  // Consume complete JSON strings first, including escaped quotes and slashes.
  return text.replace(/"(?:[^"\\]|\\.)*"|([,{]\s*)'([a-zA-Z0-9_]+)'\s*:|,(?=\s*[}\]])/g,
    (token, prefix, key, offset) => {
      if (prefix) return prefix + '"' + key + '":';
      if (token !== ",") return token;
      // A missing array element or object field is not a trailing comma.
      let i = offset - 1;
      while (i >= 0 && /\s/.test(text[i])) i--;
      return ",{[".includes(text[i]) ? token : "";
    });
}

export function extractAndRepairModelJson(rawText) {
  const { text, unclosed } = splitModelEnvelope(rawText);
  if (unclosed) return { ok: false, reason: "UNCLOSED_THINK_TAG", truncated: true };
  const candidate = balancedObject(text);
  if (!candidate) return { ok: false, reason: "TRUNCATED_OR_UNBALANCED", truncated: true };
  try {
    return { ok: true, repaired: false, data: JSON.parse(candidate) };
  } catch {
    try {
      return { ok: true, repaired: true, data: JSON.parse(repairPunctuation(candidate)) };
    } catch {
      return { ok: false, reason: "UNRECOVERABLE_SYNTAX", truncated: false };
    }
  }
}
