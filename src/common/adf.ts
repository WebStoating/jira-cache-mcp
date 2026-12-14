/**
 * Converts an Atlassian Document Format (ADF) document, which Jira REST API v3
 * returns for rich-text fields such as `description`, to plain text.
 *
 * Block nodes (paragraphs, headings, list items, code blocks, ...) become
 * lines; bullets and numbers are kept for lists. Inline nodes that carry text
 * in `attrs` (mentions, emoji, dates, cards) use that text. Unknown nodes
 * fall back to their children, so new node types degrade gracefully.
 */

interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

const BLOCK_TYPES = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "codeBlock",
  "panel",
  "rule",
  "mediaSingle",
  "mediaGroup",
  "table",
  "tableRow",
  "expand",
  "nestedExpand",
  "decisionList",
  "taskList",
]);

function isNode(value: unknown): value is AdfNode {
  return typeof value === "object" && value !== null;
}

function attr(node: AdfNode, name: string): string | undefined {
  const value = node.attrs?.[name];
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function inline(node: AdfNode): string {
  switch (node.type) {
    case "text":
      return node.text ?? "";
    case "hardBreak":
      return "\n";
    case "mention":
      return attr(node, "text") ?? "@user";
    case "emoji":
      return attr(node, "text") ?? attr(node, "shortName") ?? "";
    case "date": {
      const timestamp = Number(attr(node, "timestamp"));
      return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 10) : "";
    }
    case "status":
      return attr(node, "text") ?? "";
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      return attr(node, "url") ?? "";
    default:
      return children(node);
  }
}

function children(node: AdfNode): string {
  return (node.content ?? []).map(render).join("");
}

function block(text: string): string {
  return `${text.replace(/\n+$/, "")}\n`;
}

function indent(text: string, prefix: string): string {
  const lines = text.replace(/\n+$/, "").split("\n");
  return lines.map((line, i) => (i === 0 ? prefix : " ".repeat(prefix.length)) + line).join("\n");
}

function list(node: AdfNode, ordered: boolean): string {
  const start = Number(attr(node, "order") ?? 1);
  return (node.content ?? [])
    .map((item, i) => block(indent(children(item), ordered ? `${start + i}. ` : "- ")))
    .join("");
}

function render(node: AdfNode): string {
  switch (node.type) {
    case "doc":
      return children(node);
    case "bulletList":
      return list(node, false);
    case "orderedList":
      return list(node, true);
    case "taskItem":
      return block(`[${attr(node, "state") === "DONE" ? "x" : " "}] ${children(node)}`);
    case "tableCell":
    case "tableHeader":
      return `${children(node).trim()} | `;
    case "rule":
      return block("---");
    default:
      if (node.type && BLOCK_TYPES.has(node.type)) return block(children(node));
      return inline(node);
  }
}

export function adfToText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!isNode(value)) return "";
  return render(value)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
