import assert from "node:assert/strict";
import { test } from "node:test";
import { descriptionPreview } from "../../../packages/frontend/src/components/feature/task/description-preview";

test("the pinned description reads as plain text", () => {
  assert.equal(
    descriptionPreview("## Goal\n\nSend **title** and *state* to [Tracker](https://tracker.example).\n\n- Map states\n- [x] Skip old issues\n\n![screen](attachment:1)"),
    "Goal Send title and state to Tracker. Map states Skip old issues",
  );
  assert.equal(descriptionPreview("```ts\nconst snake_case = 1;\n```"), "const snake_case = 1;");
  assert.equal(descriptionPreview("| a | b |\n| --- | --- |\n| 1 | 2 |"), "| a | b | | 1 | 2 |");
  assert.equal(descriptionPreview("![only](attachment:1)"), "");
  assert.equal(descriptionPreview("Run:\n\n```sh\nls __pycache__ **/*.py\n```\n\nthen `rm -rf _build_`."), "Run: ls __pycache__ **/*.py then rm -rf _build_.");
  assert.equal(descriptionPreview("Поле слово_один_два и *use snake_case here* или _курсив_, но 2 * 3 * 4"), "Поле слово_один_два и use snake_case here или курсив, но 2 * 3 * 4");
  assert.equal(descriptionPreview("Run V2__create_account.sql, then __bold__ it"), "Run V2__create_account.sql, then bold it");
  assert.equal(descriptionPreview("See <https://tracker.example/issue/ABC-123>"), "See https://tracker.example/issue/ABC-123");
  assert.equal(descriptionPreview("Ensure x < max && x > min<br/>done"), "Ensure x < max && x > min done");
});
