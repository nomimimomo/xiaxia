import { stripThinkAndReasoning } from "./model.js";

// Keep provider metadata even when a safety/budget response has no visible body.
export function parseModelResponse(raw) {
  const root = raw?.response?.data ?? raw?.data ?? raw?.response ?? raw;
  const candidate = root?.candidates?.[0];
  let thoughtStripped = false;
  const read = (value) => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(read).join("");
    if (!value || typeof value !== "object") return "";
    if (value.thought === true) {
      thoughtStripped = true;
      return "";
    }
    if (typeof value.text === "string") return value.text;
    return read(value.parts ?? value.content ?? "");
  };
  const body = typeof root === "string" ? root : read(
    candidate?.content ?? root?.choices?.[0]?.message?.content ??
    root?.choices?.[0]?.text ?? root?.content ?? root?.parts ?? root?.text,
  );
  const text = stripThinkAndReasoning(body);
  thoughtStripped ||= text !== body.trim();
  return {
    text,
    finishReason: String(candidate?.finishReason ?? root?.choices?.[0]?.finish_reason ?? root?.finishReason ?? ""),
    blockReason: String(root?.promptFeedback?.blockReason ?? root?.blockReason ?? ""),
    thoughtStripped,
  };
}
