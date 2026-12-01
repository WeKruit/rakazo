import { toHast } from "mdast-util-to-hast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

export const markdownParser = unified().use(remarkParse).use(remarkGfm);
export const escapeDocumentText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Only structural markup may reach the print engine. All attributes, link destinations,
// images and raw HTML are discarded; an image's alt text is treated as literal source text.
const documentTags = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
]);
type DocumentNode = NonNullable<ReturnType<typeof toHast>>;
export function documentMarkdownHtml(source: string): string {
  const visit = (node: DocumentNode): string => {
    if (node.type === "text") return escapeDocumentText(node.value);
    if (node.type !== "root" && node.type !== "element") return "";
    const body = node.children.map(visit).join("");
    if (node.type === "root") return body;
    if (node.tagName === "br" || node.tagName === "hr") return `<${node.tagName}>`;
    if (node.tagName === "img") return escapeDocumentText(String(node.properties.alt ?? ""));
    return documentTags.has(node.tagName) ? `<${node.tagName}>${body}</${node.tagName}>` : body;
  };
  const tree = toHast(markdownParser.parse(source));
  return tree ? visit(tree) : "";
}
