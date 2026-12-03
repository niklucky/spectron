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
});
