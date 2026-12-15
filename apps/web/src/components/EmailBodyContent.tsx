import { isHtmlEmailBody } from "@rakazo/contracts";
import type { ReactNode } from "react";

const BLOCKS: Record<string, string> = {
  p: "my-2",
  div: "",
  ul: "my-2 list-disc ps-5",
  ol: "my-2 list-decimal ps-5",
  li: "",
  blockquote: "my-2 border-s-2 ps-3 text-muted-foreground",
  h1: "my-2 font-semibold",
  h2: "my-2 font-semibold",
  h3: "my-2 font-semibold",
  h4: "my-2 font-semibold",
  h5: "my-2 font-semibold",
  h6: "my-2 font-semibold",
  table: "my-2",
  tbody: "",
  thead: "",
  tr: "",
  td: "pe-3 align-top",
  th: "pe-3 text-left align-top font-semibold",
  pre: "my-2 whitespace-pre-wrap",
};
const INLINE: Record<string, string> = {
  b: "font-semibold",
  strong: "font-semibold",
  i: "italic",
  em: "italic",
  u: "underline",
  s: "line-through",
  code: "font-mono",
  span: "",
  font: "",
  small: "text-xs",
  sub: "",
  sup: "",
};
const DROPPED = new Set(["head", "title", "style", "script", "noscript", "template", "meta", "link", "img", "svg", "iframe", "object", "embed", "form", "input", "button", "select", "textarea"]);
const TABLE_PARTS = new Set(["table", "tbody", "thead", "tr"]);

function safeHref(href: string | null): string | null {
  try {
    const url = new URL(href?.trim() ?? "");
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;

/** Plain text with its web addresses as links, as mail clients show them. */
function linkedText(text: string, key: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const href = safeHref(match[0]);
    if (!href) continue;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(
      <a key={`${key}:${match.index}`} href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
        {match[0]}
      </a>,
    );
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Only an allow-list of formatting becomes elements; everything else is its text. */
function renderNode(node: Node, key: string, inLink: boolean): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? "";
    return inLink ? text : linkedText(text, key);
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  if (DROPPED.has(tag)) return null;
  if (tag === "br") return <br key={key} />;
  if (tag === "hr") return <hr key={key} className="my-3" />;
  const linkHref = tag === "a" ? safeHref(element.getAttribute("href")) : null;
  const children = [...element.childNodes]
    // Whitespace between table parts is markup layout, not content.
    .filter((child) => !(TABLE_PARTS.has(tag) && child.nodeType === Node.TEXT_NODE))
    .map((child, index) => renderNode(child, `${key}.${index}`, inLink || !!linkHref));
  if (tag === "a")
    return linkHref ? (
      <a key={key} href={linkHref} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
        {children}
      </a>
    ) : (
      <span key={key}>{children}</span>
    );
  const Tag = (tag !== "font" && (tag in BLOCKS || tag in INLINE) ? tag : "span") as "span";
  const className = BLOCKS[tag] ?? INLINE[tag] ?? "";
  return (
    <Tag key={key} className={className || undefined}>
      {children}
    </Tag>
  );
}

/**
 * An email body as the person reading it sees it: an HTML body shows its formatting and links,
 * never its source; a plain body keeps its line breaks and links.
 */
export function EmailBodyContent({ body, className }: { body: string; className?: string }) {
  if (!isHtmlEmailBody(body))
    return (
      <div className={`whitespace-pre-wrap break-words ${className ?? ""}`}>
        {linkedText(body, "text")}
      </div>
    );
  const document = new DOMParser().parseFromString(body, "text/html");
  return (
    <div className={`break-words [overflow-wrap:anywhere] ${className ?? ""}`}>
      {[...document.body.childNodes].map((node, index) => renderNode(node, `n${index}`, false))}
    </div>
  );
}
