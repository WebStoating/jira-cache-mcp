import assert from "node:assert/strict";
import { test } from "node:test";
import { adfToText } from "./adf.ts";

const text = (value: string, marks?: unknown[]) => ({ type: "text", text: value, marks });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content });

test("returns empty text for empty values", () => {
  for (const value of [null, undefined, "", doc()]) {
    assert.equal(adfToText(value), "");
  }
});

test("passes plain strings through", () => {
  assert.equal(adfToText("  plain text  "), "plain text");
});

test("turns paragraphs and headings into lines", () => {
  const value = doc(
    { type: "heading", attrs: { level: 2 }, content: [text("Steps")] },
    paragraph(text("Open the "), text("login", [{ type: "strong" }]), text(" page.")),
    paragraph(text("Line one"), { type: "hardBreak" }, text("Line two")),
  );
  assert.equal(adfToText(value), "Steps\nOpen the login page.\nLine one\nLine two");
});

test("keeps bullets, numbers and nested lists", () => {
  const value = doc({
    type: "bulletList",
    content: [
      { type: "listItem", content: [paragraph(text("first"))] },
      {
        type: "listItem",
        content: [
          paragraph(text("second")),
          {
            type: "orderedList",
            attrs: { order: 3 },
            content: [{ type: "listItem", content: [paragraph(text("nested"))] }],
          },
        ],
      },
    ],
  });
  assert.equal(adfToText(value), "- first\n- second\n  3. nested");
});

test("uses the text of mentions, emoji, links and code blocks", () => {
  const value = doc(
    paragraph(
      { type: "mention", attrs: { id: "1", text: "@Alice" } },
      text(" see "),
      { type: "inlineCard", attrs: { url: "https://example.com" } },
      text(" "),
      { type: "emoji", attrs: { shortName: ":smile:", text: "😄" } },
    ),
    { type: "codeBlock", attrs: { language: "js" }, content: [text("let x = 1;")] },
  );
  assert.equal(adfToText(value), "@Alice see https://example.com 😄\nlet x = 1;");
});

test("falls back to children for unknown nodes", () => {
  assert.equal(
    adfToText(doc({ type: "futureNode", content: [paragraph(text("still here"))] })),
    "still here",
  );
});
