// Text patterns for ui-regressions.mjs, kept apart so they can be tested offline.
// A mixed-case or letter-digit token of 5–8 characters with no vowel pattern a word would have:
// "YaUqUV", "TyELq2", "3qtlhN". Ordinary words and names ("Google", "Atlanta") do not match.
export const RAW_ID =
  /^(?=.{5,8}$)[A-Za-z0-9]*(?:[a-z][A-Z]|[A-Z]{2}[a-z]|\d[A-Za-z]|[A-Za-z]\d)[A-Za-z0-9]*$/;
export const SUPPLIER =
  /\b(?:exa|coresignal|fullenrich|contactout|leadmagic|instantly|composio|juicebox|serper)\b/i;
export const TOOL_NAME =
  /\b(?:agent_run|ask_user|delegate_work|search_history|recruiting_[a-z_]+|mcp__\w+|work_estimate)\b/;
/** The strings on a page that look like raw IDs: short chips, buttons and links only. */
// CamelCase words and brands ("LinkedIn", "iPhone", "GitHub") are words, not IDs.
const CAMEL_WORD = /^[a-z]*(?:[A-Z][a-z]+)+$/;
export function rawIds(texts) {
  return [
    ...new Set(
      texts
        .map((text) => text.trim())
        .filter((text) => RAW_ID.test(text) && !CAMEL_WORD.test(text)),
    ),
  ];
}

/**
 * Runs in the page (pass it to page.evaluate). Every visible control, heading and line of text in
 * the window that something else is drawn over: the top element at its centre or a quarter in from
 * either side is neither it nor inside it. Hit-target padding and resize handles a few pixels into
 * an edge are left alone by sampling inside the box. With `inFlowOnly`, only covers by elements
 * that are not a floating corner control count: mid-scroll, the corner dock or role-chat button
 * floating over content is expected, like any floating action button.
 */
export function coveredElements({ inFlowOnly = false } = {}) {
  const TEXT = new Set(["P", "SPAN", "LABEL", "TD", "TH", "LI", "H1", "H2", "H3"]);
  const BLOCK = "p,li,div,button,a,input,textarea,table,ul,ol";
  const describe = (el) =>
    `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40)}"`;
  const floating = (el) => {
    for (let node = el; node; node = node.parentElement) {
      const { position } = getComputedStyle(node);
      if (position === "fixed" || position === "absolute") return node;
    }
    return null;
  };
  const clipped = (el, x, y) => {
    for (let node = el.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (!/(auto|scroll|hidden|clip)/.test(style.overflowX + style.overflowY)) continue;
      const box = node.getBoundingClientRect();
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) return true;
    }
    return false;
  };
  const scrolls = (node) =>
    node.scrollHeight > node.clientHeight + 4 &&
    /(auto|scroll)/.test(getComputedStyle(node).overflowY);
  // A row inside a list that scrolls on its own, in the middle of the page, is mid-page content
  // even when that list is scrolled to its end.
  const nested = (el) => {
    let inner = false;
    for (let node = el.parentElement; node; node = node.parentElement)
      if (scrolls(node)) {
        if (inner) return true;
        inner = true;
      }
    return false;
  };
  const found = new Set();
  const selector =
    'button,a[href],input,textarea,select,[role="button"],[role="tab"],h1,h2,h3,p,label,span,td,th,li';
  for (const el of document.querySelectorAll(selector)) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    if (TEXT.has(el.tagName) && (!el.textContent.trim() || el.querySelector(BLOCK))) continue;
    // Hit tests pass through it, so it cannot be told apart from what is under it.
    if (getComputedStyle(el).pointerEvents === "none") continue;
    const box = el.getBoundingClientRect();
    if (box.width < 4 || box.height < 4) continue;
    const y = box.top + box.height / 2;
    for (const x of [
      box.left + box.width / 4,
      box.left + box.width / 2,
      box.right - box.width / 4,
    ]) {
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || clipped(el, x, y)) continue;
      const top = document.elementFromPoint(x, y);
      if (!top || el.contains(top) || top.contains(el)) continue;
      // Rows scrolling under a sticky header or pager is how sticky works.
      let sticky = false;
      for (let node = top; node && !node.contains(el); node = node.parentElement)
        if (getComputedStyle(node).position === "sticky") sticky = true;
      if (sticky) break;
      const layer = floating(top);
      // A sheet or panel over the whole window (a phone profile, a dialog) hides the page on purpose.
      const sheet = (layer ?? top).getBoundingClientRect();
      if (sheet.width * sheet.height >= innerWidth * innerHeight * 0.9) break;
      // The corner dock (fixed) and the role-chat button (a floating button).
      const cornerControl =
        layer && (getComputedStyle(layer).position === "fixed" || layer.matches("button"));
      if (cornerControl && (inFlowOnly || nested(el))) break;
      found.add(`${describe(el)} is under ${describe(layer ?? top)}`);
      break;
    }
  }
  return [...found];
}
