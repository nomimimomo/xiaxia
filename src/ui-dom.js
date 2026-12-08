// Shared lightweight DOM helpers for frontend views.

export function E(tag, text, cls) {
  const n = document.createElement(tag);
  if (text !== undefined && text !== null) n.textContent = String(text);
  if (cls) n.className = cls;
  return n;
}

export function disclosure(parent, title, open = false, cls = "") {
  const d = E("details", undefined, cls || undefined);
  d.open = !!open;
  d.append(E("summary", title));
  parent.append(d);
  return d;
}

export function switchRow(ui, parent, label, checked, helpText = "") {
  const wrap = E("div", undefined, "sj-setting-item");
  const input = ui.field(wrap, label, !!checked, "checkbox");
  if (helpText) wrap.append(E("small", helpText, "sj-help"));
  parent.append(wrap);
  return input;
}

export async function copyTextWithFallback(ui, text, parent) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.style.cssText = "position:fixed;left:-9999px";
  document.body.append(field);
  field.select();
  const copied = document.execCommand("copy");
  field.remove();
  if (!copied && parent) {
    const manual = ui.field(
      parent,
      "请长按或选择以下内容后复制",
      text,
      "textarea",
    );
    manual.focus();
    manual.select();
  }
}

export function downloadJson(name, value) {
  const url = URL.createObjectURL(
    new Blob(
      [typeof value === "string" ? value : JSON.stringify(value, null, 2)],
      { type: "application/json;charset=utf-8" },
    ),
  );
  const a = E("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
