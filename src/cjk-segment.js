// 0-dependency hybrid CJK segmenter with lazy singleton Intl.Segmenter cache
// and deterministic character 2-gram fallback for legacy WebView runtimes.

const ALNUM_OR_CJK_RE = /[a-z0-9]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const HAS_KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HAS_HANGUL_RE = /[\p{Script=Hangul}]/u;
const IS_ALNUM_START_RE = /^[a-z0-9]/;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;

// Common standalone single-character CJK particles / auxiliaries excluded from word tokens.
const CJK_STOPWORDS = new Set([
  "的", "了", "在", "是", "和", "与", "着", "过", "得", "地", "而", "之", "也",
  "就", "都", "把", "被", "让", "给", "对", "从", "向", "于", "吗", "呢", "吧",
  "は", "が", "の", "を", "に", "で", "へ", "と", "も", "や", "か", "ね", "よ",
]);

let cachedSupportRef = null;
let cachedSupported = false;
const segmenterCache = new Map();
const protectedMatcherCache = new WeakMap();

function syncSupportCache() {
  if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") {
    cachedSupportRef = null;
    cachedSupported = false;
    segmenterCache.clear();
    return false;
  }
  if (cachedSupportRef !== Intl.Segmenter) {
    cachedSupportRef = Intl.Segmenter;
    segmenterCache.clear();
    try {
      cachedSupported = typeof Intl.Segmenter.supportedLocalesOf === "function"
        ? Intl.Segmenter.supportedLocalesOf(["zh", "ja", "ko"]).length > 0
        : true;
    } catch {
      cachedSupported = false;
    }
  }
  return cachedSupported;
}

export function hasIntlSegmenter() {
  return syncSupportCache();
}

function getSegmenter(locale) {
  if (!syncSupportCache()) return null;
  if (segmenterCache.has(locale)) return segmenterCache.get(locale);
  try {
    const supported = typeof Intl.Segmenter.supportedLocalesOf === "function"
      ? Intl.Segmenter.supportedLocalesOf([locale])
      : [locale];
    const seg = supported.length > 0
      ? new Intl.Segmenter(locale, { granularity: "word" })
      : null;
    segmenterCache.set(locale, seg);
    return seg;
  } catch {
    segmenterCache.set(locale, null);
    return null;
  }
}

function normalizeProtectedList(protectedTerms) {
  if (!protectedTerms) return null;
  if (Array.isArray(protectedTerms) && protectedMatcherCache.has(protectedTerms)) {
    return protectedMatcherCache.get(protectedTerms);
  }
  const seen = new Set();
  const list = [];
  for (const raw of protectedTerms) {
    const term = String(raw ?? "").trim().toLowerCase();
    if (!term || seen.has(term)) continue;
    seen.add(term);
    list.push(term);
  }
  if (!list.length) {
    if (Array.isArray(protectedTerms)) protectedMatcherCache.set(protectedTerms, null);
    return null;
  }
  list.sort((a, b) => b.length - a.length);
  const matcher = list.length <= 500
    ? { re: new RegExp(list.map(t => t.replace(REGEX_META_RE, "\\$&")).join("|"), "gu"), list }
    : { re: null, list };
  if (Array.isArray(protectedTerms)) protectedMatcherCache.set(protectedTerms, matcher);
  return matcher;
}

function splitProtectedSpans(text, matcher) {
  if (!matcher) return [{ text, isProtected: false }];
  const spans = [];
  if (matcher.re) {
    matcher.re.lastIndex = 0;
    let cursor = 0;
    let match;
    while ((match = matcher.re.exec(text)) !== null) {
      if (match.index > cursor) spans.push({ text: text.slice(cursor, match.index), isProtected: false });
      spans.push({ text: match[0], isProtected: true });
      cursor = match.index + match[0].length;
    }
    if (cursor < text.length) spans.push({ text: text.slice(cursor), isProtected: false });
    return spans.length ? spans : [{ text, isProtected: false }];
  }
  // Linear fallback for unusually large term lists (> 500 entries).
  const ranges = [];
  for (const term of matcher.list) {
    let from = 0;
    while ((from = text.indexOf(term, from)) !== -1) {
      const end = from + term.length;
      let overlaps = false;
      for (const r of ranges) {
        if (from < r[1] && end > r[0]) { overlaps = true; break; }
      }
      if (!overlaps) ranges.push([from, end]);
      from = end;
    }
  }
  if (!ranges.length) return [{ text, isProtected: false }];
  ranges.sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) spans.push({ text: text.slice(cursor, start), isProtected: false });
    spans.push({ text: text.slice(start, end), isProtected: true });
    cursor = end;
  }
  if (cursor < text.length) spans.push({ text: text.slice(cursor), isProtected: false });
  return spans;
}

function detectRunLocale(run, overrideLocale) {
  if (overrideLocale === "zh" || overrideLocale === "ja" || overrideLocale === "ko") {
    return overrideLocale;
  }
  if (HAS_KANA_RE.test(run)) return "ja";
  if (HAS_HANGUL_RE.test(run)) return "ko";
  return "zh";
}

function isFilteredStopword(token) {
  return token.length === 1 && CJK_STOPWORDS.has(token);
}

function addBigramsAndAlnum(text, bigramSet, wordSet, useFallbackForWords) {
  ALNUM_OR_CJK_RE.lastIndex = 0;
  let match;
  while ((match = ALNUM_OR_CJK_RE.exec(text)) !== null) {
    const run = match[0];
    if (IS_ALNUM_START_RE.test(run)) {
      bigramSet.add(run);
      wordSet.add(run);
      continue;
    }
    const chars = Array.from(run);
    if (chars.length === 1) {
      if (useFallbackForWords && !isFilteredStopword(chars[0])) wordSet.add(chars[0]);
      continue;
    }
    for (let i = 1; i < chars.length; i++) {
      bigramSet.add(chars[i - 1] + chars[i]);
    }
  }
}

export function segmentMixedTokens(input, options = {}) {
  const text = String(input ?? "").toLowerCase();
  if (!text) return { wordTokens: [], bigramTokens: [], allTokens: [], usedFallback: Boolean(options?.forceFallback) || !hasIntlSegmenter() };

  const forceFallback = options?.forceFallback === true;
  const matcher = normalizeProtectedList(options?.protectedTerms);
  const overrideLocale = options?.locale;

  const wordSet = new Set();
  const bigramSet = new Set();
  let usedFallback = forceFallback || !hasIntlSegmenter();

  const spans = splitProtectedSpans(text, matcher);
  for (const span of spans) {
    if (span.isProtected) {
      wordSet.add(span.text);
      // Keep 2-gram fallback channel on protected spans so partial proper-noun lookups remain retrievable.
      addBigramsAndAlnum(span.text, bigramSet, wordSet, false);
      continue;
    }
    const part = span.text;
    ALNUM_OR_CJK_RE.lastIndex = 0;
    let match;
    while ((match = ALNUM_OR_CJK_RE.exec(part)) !== null) {
      const run = match[0];
      if (IS_ALNUM_START_RE.test(run)) {
        wordSet.add(run);
        bigramSet.add(run);
        continue;
      }
      const chars = Array.from(run);
      if (chars.length === 1) {
        if (!isFilteredStopword(chars[0])) wordSet.add(chars[0]);
        continue;
      }
      for (let i = 1; i < chars.length; i++) {
        bigramSet.add(chars[i - 1] + chars[i]);
      }
      if (forceFallback) continue;
      const seg = getSegmenter(detectRunLocale(run, overrideLocale));
      if (!seg) {
        usedFallback = true;
        continue;
      }
      for (const item of seg.segment(run)) {
        if (!item.isWordLike) continue;
        const tok = item.segment;
        if (!tok || isFilteredStopword(tok)) continue;
        // ICU often fuses a noun with a trailing particle (e.g. "桜の", "我的").
        // Expose the leading content char as a word token so single-char queries hit postings.
        if (tok.length === 2 && isFilteredStopword(tok[1]) && !isFilteredStopword(tok[0])) {
          wordSet.add(tok[0]);
          continue;
        }
        wordSet.add(tok);
      }
    }
  }

  const wordTokens = [...wordSet];
  const bigramTokens = [...bigramSet];
  const allSet = new Set(wordTokens);
  for (const tok of bigramTokens) allSet.add(tok);
  return {
    wordTokens,
    bigramTokens,
    allTokens: [...allSet],
    usedFallback,
  };
}
