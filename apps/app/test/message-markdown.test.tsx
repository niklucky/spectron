import React from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { formatMarkdown, continueList } from "../../../packages/frontend/src/components/feature/task/markdown-format";
import { MessageMarkdown } from "../../../packages/frontend/src/components/ui/message-markdown";
import { AttachmentMarkdown } from "../../../packages/frontend/src/components/feature/task/attachment-markdown";
import { fileLink, insertAttachmentLinks } from "../../../packages/frontend/src/components/feature/task/attachment-input";
import type { ProjectFileSummary } from "@spectron/shared";

// The test runner uses classic JSX for components outside the app package.
Object.assign(globalThis, { React });

const render = (text: string) => renderToStaticMarkup(<MessageMarkdown text={text} />);

test("renders fenced scripts literally and supports quotes, links and tables", () => {
  const script = '#!/usr/bin/env bash\n  echo "$body" <file>\n# not a heading\n';
  const html = render('Сюда фиксирую скрипт\n\n```bash\n' + script + '```\n\n> quoted\n\n[Link](https://example.com)\n\n| A | B |\n| - | - |\n| 1 | 2 |');
  assert.match(html, /<pre><code class="language-bash">/);
  assert.ok(html.includes(script.replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')));
  assert.match(html, /<blockquote>/);
  assert.match(html, /href="https:\/\/example.com"/);
  assert.match(html, /<table>/);
  assert.doesNotMatch(html, /<h1>/);
});

test("does not execute HTML or unsafe links or load remote images", () => {
  const html = render('<script>alert(1)</script>\n\n[x](javascript:alert)\n\n![remote](https://example.com/image.png)');
  assert.doesNotMatch(html, /<script|href="javascript:|<img/);
});

test("resolves Tracker images with sizes, but leaves code examples literal", () => {
  const markup = '![image.png](/ajax/v2/attachments/1311?inline=true =613x102)';
  const images: string[] = [];
  const html = renderToStaticMarkup(<MessageMarkdown text={markup + '\n\n```\n' + markup + '\n```'} renderImage={image => {
    images.push(image.id);
    assert.equal(image.width, 613);
    return <img src="/api/files/local" alt={image.filename} />;
  }} />);
  assert.deepEqual(images, ['1311']);
  assert.match(html, /src="\/api\/files\/local"/);
  assert.ok(html.includes(markup));
});

test("renders Markdown around structured mentions", () => {
  const html = renderToStaticMarkup(<MessageMarkdown text={"**Hello** [@Nik](#comment-mention-1)\n\n> reply"} mentions={[{href: '#comment-mention-1', label: 'Nik', title: 'Member'}]} />);
  assert.match(html, /<strong>Hello<\/strong>/);
  assert.match(html, /<span[^>]* title="Member">@Nik<\/span>/);
  assert.match(html, /<blockquote>/);
});

test("attachment links preserve odd filenames and resolve only attached files", () => {
  const file: ProjectFileSummary = {
    id: "stored", projectId: "project", projectFileId: "attachment", projectName: "Project",
    filename: "Screenshot [1] & notes.png", contentType: "image/png", sizeBytes: 10,
    uploadedBy: "user", createdAt: "2026-12-01T00:00:00Z",
  };
  const link = fileLink(file);
  const { text, caret } = insertAttachmentLinks("See this, please.", 4, 8, [link]);
  assert.equal(text, `See ${link}, please.`);
  assert.equal(caret, 4 + link.length);
  const html = renderToStaticMarkup(<AttachmentMarkdown text={`- ${text}\n- [Site](https://example.com)`} files={[file]} />);
  assert.match(html, /<li>See /);
  assert.match(html, /href="\/api\/files\/project\/attachment"/);
  assert.match(html, /Screenshot \[1\] &amp; notes\.png/);
  assert.match(html, /data-attachment-preview/);
  assert.match(html, /href="https:\/\/example\.com"/);
  const removed = renderToStaticMarkup(<AttachmentMarkdown text={text} files={[]} />);
  assert.match(removed, /File unavailable/);
  assert.doesNotMatch(removed, /href=|<img/);
});

test("bold and italic toggle around the selection without wrapping adjacent spaces", () => {
  const bold = formatMarkdown("a word here", 1, 7, "bold");
  assert.equal(bold.text, "a **word** here");
  assert.equal(bold.text.slice(bold.start, bold.end), "word");
  const both = formatMarkdown(bold.text, bold.start, bold.end, "italic");
  assert.match(render(both.text), /<em><strong>word<\/strong><\/em>/);
  assert.deepEqual(formatMarkdown(both.text, both.start, both.end, "italic"), bold);
  assert.equal(formatMarkdown("**word**", 0, 8, "bold").text, "word");
  assert.deepEqual(formatMarkdown("Hi ", 3, 3, "bold"), { text: "Hi ****", start: 5, end: 5, mentions: [] });
});

test("list controls change whole lines, excluding a trailing newline and preserving indentation", () => {
  const original = "one\n  two\nthree";
  const list = formatMarkdown(original, 1, 10, "bullets");
  assert.equal(list.text, "- one\n  - two\nthree");
  assert.match(render(list.text), /<ul>/);
  const numbers = formatMarkdown(list.text, list.start, list.end, "numbers");
  assert.equal(numbers.text, "1. one\n  2. two\nthree");
  assert.match(render(numbers.text), /<ol>/);
  assert.equal(formatMarkdown(numbers.text, numbers.start, numbers.end, "numbers").text, original);
  assert.deepEqual(formatMarkdown("\nnext", 0, 0, "bullets"), { text: "- \nnext", start: 2, end: 2, mentions: [] });
});

test("a newline continues a list, increments numbers and ends on a blank item", () => {
  assert.equal(continueList("9. step", 7)?.text, "9. step\n10. ");
  assert.equal(continueList("  - task", 8)?.text, "  - task\n  - ");
  assert.equal(continueList("- task\n- ", 9)?.text, "- task\n");
  assert.equal(continueList("regular text", 12), null);
});

test("formatting preserves mentions and inline file URLs across multiple lines", () => {
  const text = "@Nik\n@Sam [plan](/api/files/project/file)";
  const mentions = [
    { start: 0, end: 4, label: "Nik", userId: "a" },
    { start: 5, end: 9, label: "Sam", userId: "b" },
  ];
  const list = formatMarkdown(text, 0, text.length, "bullets", mentions);
  const bold = formatMarkdown(list.text, 2, 6, "bold", list.mentions);
  assert.deepEqual(bold.mentions.map(m => [m.userId, bold.text.slice(m.start, m.end)]), [["a", "@Nik"], ["b", "@Sam"]]);
  assert.match(render(bold.text), /href="\/api\/files\/project\/file"/);
});

test("emphasis joins separate spans instead of stripping mismatched ends", () => {
  for (const format of ["bold", "italic"] as const) {
    const marker = format === "bold" ? "**" : "*";
    const text = `${marker}a${marker} and ${marker}b${marker}`;
    const joined = `${marker}a and b${marker}`;
    assert.equal(formatMarkdown(text, 0, text.length, format).text, joined);
    assert.equal(formatMarkdown(text, marker.length, text.length - marker.length, format).text, joined);
  }
});

test("emphasis extends existing spans across plain text on either side", () => {
  for (const format of ["bold", "italic"] as const) {
    const marker = format === "bold" ? "**" : "*";
    for (const source of [
      `hello ${marker}@Nik${marker} there`,
      `${marker}hello${marker} @Nik there`,
      `hello @Nik ${marker}there${marker}`,
      `hello ${marker.replaceAll("*", "_")}@Nik${marker.replaceAll("*", "_")} there`,
    ]) {
      const start = source.indexOf("@Nik");
      const result = formatMarkdown(source, 0, source.length, format, [{ start, end: start + 4, label: "Nik", userId: "a" }]);
      assert.equal(result.text, `${marker}hello @Nik there${marker}`);
      assert.deepEqual(result.mentions.map(m => result.text.slice(m.start, m.end)), ["@Nik"]);
      assert.equal(formatMarkdown(result.text, result.start, result.end, format).text, "hello @Nik there");
    }
  }
});

test("list buttons preserve task items and continue them unchecked", () => {
  const tasks = "- [ ] task\n  * [x] done\n1. [X] complete";
  for (const format of ["bullets", "numbers"] as const) {
    const result = formatMarkdown(tasks, 0, tasks.length, format);
    assert.deepEqual(result, { text: tasks, start: 0, end: tasks.length, mentions: [] });
    const mixed = tasks + "\nplain";
    const list = formatMarkdown(mixed, 0, mixed.length, format);
    assert.equal(list.text, tasks + (format === "bullets" ? "\n- plain" : "\n1. plain"));
    assert.equal(formatMarkdown(list.text, list.start, list.end, format).text, mixed);
  }
  assert.equal(continueList("- [x] done", 10)?.text, "- [x] done\n- [ ] ");
  assert.equal(continueList("- [ ] ", 6)?.text, "");
  assert.equal(formatMarkdown("- [ ] task", 2, 10, "bold").text, "- [ ] **task**");
});

test("unwrapping emphasis preserves literal stars in text and code", () => {
  for (const body of ["2 * 3 * 4", "`a* + *b`", "a\\* and \\*b"]) {
    assert.equal(formatMarkdown(`*${body}*`, 0, body.length + 2, "italic").text, body);
  }
});

test("emphasis respects list markers and paragraph breaks across a selection", () => {
  const source = "- one\n- two\n\n1. three\n2. four";
  const bold = formatMarkdown(source, 0, source.length, "bold");
  assert.equal(bold.text, "- **one**\n- **two**\n\n1. **three**\n2. **four**");
  assert.equal(formatMarkdown(bold.text, bold.start, bold.end, "bold").text, source);
  assert.equal(formatMarkdown("one\n\ntwo", 0, 8, "italic").text, "*one*\n\n*two*");
});

test("emphasis uses matching spans around links, code, escapes and punctuation", () => {
  for (const marker of ["*", "**"]) {
    for (const gap of [" [link](https://x.io/a*b) ", " `x*y` and ", " \\* ", "/"]) {
      const source = `${marker}a${marker}${gap}${marker}b${marker}`;
      const format = marker === "*" ? "italic" : "bold";
      const result = formatMarkdown(source, 0, source.length, format);
      assert.equal(result.text, `${marker}a${gap}b${marker}`);
      assert.equal(formatMarkdown(result.text, result.start, result.end, format).text, `a${gap}b`);
    }
  }
});

test("emphasis formats mixed lines together and skips empty lines", () => {
  for (const marker of ["*", "**"]) {
    const source = `${marker}one${marker}\n\ntwo`;
    const format = marker === "*" ? "italic" : "bold";
    const result = formatMarkdown(source, 0, source.length, format);
    assert.equal(result.text, `${marker}one${marker}\n\n${marker}two${marker}`);
    assert.equal(formatMarkdown(result.text, result.start, result.end, format).text, "one\n\ntwo");
  }
});

test("emphasis preserves task boxes, headings and quotes", () => {
  const source = "- [ ] task\n- [x] done\n\n# Head\n\n> quote";
  const bold = formatMarkdown(source, 0, source.length, "bold");
  assert.equal(bold.text, "- [ ] **task**\n- [x] **done**\n\n# **Head**\n\n> **quote**");
  const html = render(bold.text);
  assert.match(html, /type="checkbox"/);
  assert.match(html, /<h1><strong>Head<\/strong><\/h1>/);
  assert.match(html, /<blockquote>/);
  assert.equal(formatMarkdown(bold.text, bold.start, bold.end, "bold").text, source);
});
