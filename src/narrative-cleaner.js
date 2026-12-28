const hidden = new Set(["script","style","think","thinking","milktea"]);
const containers = new Set(["div","section","aside","table"]);
const blocks = new Set(["p","br","hr","div","section","article","aside","main","table","tr","li",
  "ul","ol","details","summary","blockquote","header","footer","pre","h1","h2","h3","h4","h5","h6"]);
const html = new Set([...blocks,...hidden,"span","strong","em","b","i","u","a","s","small","font",
  "code","img","td","th","thead","tbody","tfoot","label","button","sup","sub","center","mark"]);
const entities = { amp:"&", lt:"<", gt:">", quot:'"', apos:"'", nbsp:" ", hellip:"…", mdash:"—" };

function decode(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (all, key) => {
    if (key[0] !== "#") return Object.hasOwn(entities,key.toLowerCase()) ? entities[key.toLowerCase()] : all;
    const n = Number(key.slice(1).replace(/^x/i,"0x"));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : all;
  }).replace(/\r\n?/g,"\n").replace(/[ \t]*\n[ \t]*/g,"\n").replace(/\n{3,}/g,"\n\n").trim();
}

function statusTag(tag) {
  for (const [attr] of tag.matchAll(/\s+(?:class|id|data-[\w:-]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=\s|\/?>)/gi))
    if (/status|stat|hud|panel|card|state|sheet|info|bar|sidebar/i.test(attr)) return true;
  return false;
}

// Store source offsets, not nested substrings. A balanced outer block dominates its children.
export function extractCleanNarrative(rawMes, options = {}) {
  const raw = String(rawMes ?? "");
  const stack = [], ranges = [];
  let usedFallback = false;
  const tags = /<!--[\s\S]*?-->|<(\/?)([a-z][\w:-]*)\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  for (const token of raw.matchAll(tags)) {
    const [tag, close, name] = token;
    const start = token.index, end = start + tag.length;
    const parent = stack.at(-1);
    if (["script","style"].includes(parent?.key) && !(close && name.toLowerCase() === parent.key)) continue;
    if (!name) { ranges.push({start,end,kind:"comment"}); continue; }
    const key = name.toLowerCase();
    if (!html.has(key)) continue;
    const kind = hidden.has(key) ? "hidden" : key === "details" ? "details" :
      containers.has(key) && statusTag(tag) ? "status" : "";
    if (!close && !/\/\s*>$/.test(tag) && !["br","hr","img"].includes(key)) {
      stack.push({ key, start, kind });
    } else if (close) {
      if (stack.at(-1)?.key !== key) {
        usedFallback = true;
        continue;
      }
      const open = stack.pop();
      if (open.kind) ranges.push({start:open.start, end, kind:open.kind});
    }
  }
  if (stack.length) usedFallback = true;
  const stripTags = s => s.replace(tags, (tag, close, name) => {
    if (!name) return "";
    const key = name.toLowerCase();
    return blocks.has(key) ? "\n" : html.has(key) ? (key === "td" ? " " : "") : tag;
  });
  ranges.sort((a,b) => a.start - b.start);
  function render(rescue, empty = false) {
    let cursor = 0, strippedBlocks = 0, strippedChars = 0;
    let rescuedUntil = 0;
    const parts = [];
    for (const range of ranges) {
      const { start, end, kind } = range;
      if (start < cursor) continue;
      if (kind === "status" || kind === "details") {
        if (start < rescuedUntil) continue;
        // A narrative anchor inside a panel wins over the panel's label.
        const inner = raw.slice(start,end);
        const plain = stripTags(inner).trim();
        const anchor = /<(?:article|main)\b|(?:class|id|data-\w+)\s*=\s*["']?(?:story|narrative|正文|plot|mes_text)/i;
        const prose = /[“「『。！？]|[a-z]{2,}\s+[a-z][a-z ]{0,100}[.!?]|[一-龥]{12}/i;
        const widget = /<(?:table|details)\b|[:：]|\d+\s*[%/]|^(?:状态|面板|HP|MP|HUD)/i;
        if (anchor.test(inner) || prose.test(plain) || (rescue && (empty || !widget.test(inner.slice(inner.indexOf(">")+1))))) {
          usedFallback = true;
          rescuedUntil = end;
          continue;
        }
      }
      parts.push(raw.slice(cursor,start),"\n");
      cursor = end;
      strippedBlocks++;
      strippedChars += end - start;
    }
    parts.push(raw.slice(cursor));
    return { text:decode(stripTags(parts.join(""))), strippedBlocks, strippedChars };
  }
  let result = render(false);
  if (!result.text || (raw.length > 100 && result.text.length < (options.minTextLength ?? 20))) {
    usedFallback = true;
    result = render(true, !result.text);
  }
  return { ...result, usedFallback };
}
