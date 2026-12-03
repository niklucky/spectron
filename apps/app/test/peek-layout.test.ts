import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultModalRect,
  defaultPeekLayout,
  fitModalRect,
  maximizedRect,
  modalMinSize,
  moveModalRect,
  parsePeekLayout,
  peekDefaultWidth,
  peekMinWidth,
  resizeModalRect,
  sidebarWidthIn,
} from "../../../packages/frontend/src/components/ui/peek/peek-layout";

const screen = { width: 1440, height: 900 };

test("a stored layout is read back, and anything malformed falls back to the default", () => {
  const stored = { mode: "modal", maximized: true, sidebarWidth: 720, modal: { x: 10, y: 20, width: 800, height: 600 } };
  assert.deepEqual(parsePeekLayout(JSON.stringify(stored)), stored);
  for (const raw of [null, undefined, "", "nope", "[]", "42", "null"]) assert.deepEqual(parsePeekLayout(raw), defaultPeekLayout);
  assert.deepEqual(
    parsePeekLayout(JSON.stringify({ mode: "popup", maximized: "yes", sidebarWidth: -4, modal: { x: 1, y: 2, width: 0, height: 300 } })),
    defaultPeekLayout,
  );
  // A half-written rectangle is dropped; the rest is kept.
  assert.deepEqual(parsePeekLayout(JSON.stringify({ mode: "modal", modal: { x: 1, y: 2, width: "wide" } })), {
    ...defaultPeekLayout,
    mode: "modal",
  });
});

test("the docked window keeps part of its view visible, and takes a narrow view whole", () => {
  assert.equal(sidebarWidthIn(peekDefaultWidth, 1200), peekDefaultWidth);
  assert.equal(sidebarWidthIn(2000, 1200), 1040);
  assert.equal(sidebarWidthIn(100, 1200), peekMinWidth);
  assert.equal(sidebarWidthIn(peekDefaultWidth, 700), 540);
  assert.equal(sidebarWidthIn(peekDefaultWidth, 580), 580);
  assert.equal(sidebarWidthIn(peekDefaultWidth, 390), 390);
});

test("a maximized window leaves a margin, smaller on a phone", () => {
  assert.deepEqual(maximizedRect(screen), { x: 16, y: 16, width: 1408, height: 868 });
  assert.deepEqual(maximizedRect({ width: 390, height: 800 }), { x: 8, y: 8, width: 374, height: 784 });
});

test("the floating window starts centered and never larger than the screen", () => {
  assert.deepEqual(defaultModalRect(screen), { x: 260, y: 56, width: 920, height: 760 });
  const small = defaultModalRect({ width: 800, height: 500 });
  assert.deepEqual(small, { x: 16, y: 16, width: 768, height: 468 });
  // A phone: narrower than the smallest window plus its margins. The window takes the width and stays on screen.
  assert.deepEqual(defaultModalRect({ width: 390, height: 800 }), { x: 0, y: 16, width: 390, height: 760 });
  assert.deepEqual(defaultModalRect({ width: 460, height: 380 }), { x: 10, y: 16, width: 440, height: 360 });
  assert.deepEqual(defaultModalRect({ width: 320, height: 300 }), { x: 0, y: 0, width: 320, height: 300 });
});

test("a floating window is fitted to the screen with its header in reach", () => {
  // Left over from a larger screen.
  assert.deepEqual(fitModalRect({ x: 1800, y: 1000, width: 2000, height: 1400 }, screen), { x: 1280, y: 852, width: 1440, height: 900 });
  // It may hang over the sides, never above the top.
  assert.deepEqual(fitModalRect({ x: -5000, y: -300, width: 600, height: 400 }, screen), { x: -440, y: 0, width: 600, height: 400 });
  // Too small becomes the minimum; on a screen smaller than the minimum, the screen.
  assert.deepEqual(fitModalRect({ x: 100, y: 100, width: 10, height: 10 }, screen), { x: 100, y: 100, ...modalMinSize });
  assert.deepEqual(fitModalRect({ x: 0, y: 0, width: 10, height: 10 }, { width: 390, height: 300 }), { x: 0, y: 0, width: 390, height: 300 });
});

test("dragging moves the window without changing its size", () => {
  const rect = { x: 260, y: 56, width: 920, height: 760 };
  assert.deepEqual(moveModalRect(rect, -200, 60, screen), { x: 60, y: 116, width: 920, height: 760 });
  assert.deepEqual(moveModalRect(rect, 0, -500, screen), { ...rect, y: 0 });
});

test("resizing moves only the dragged edges and stops at the minimum size and the screen", () => {
  const rect = { x: 200, y: 100, width: 800, height: 600 };
  assert.deepEqual(resizeModalRect(rect, "se", -160, -100, screen), { x: 200, y: 100, width: 640, height: 500 });
  assert.deepEqual(resizeModalRect(rect, "nw", 50, 40, screen), { x: 250, y: 140, width: 750, height: 560 });
  assert.deepEqual(resizeModalRect(rect, "e", 100, 999, screen), { ...rect, width: 900 });
  // The opposite edge stays put at the minimum.
  assert.deepEqual(resizeModalRect(rect, "w", 5000, 0, screen), { x: 1000 - modalMinSize.width, y: 100, width: modalMinSize.width, height: 600 });
  assert.deepEqual(resizeModalRect(rect, "n", 0, 5000, screen), { x: 200, y: 700 - modalMinSize.height, width: 800, height: modalMinSize.height });
  // An edge does not leave the screen.
  assert.deepEqual(resizeModalRect(rect, "ne", 5000, -5000, screen), { x: 200, y: 0, width: 1240, height: 700 });
  assert.deepEqual(resizeModalRect(rect, "sw", -5000, 5000, screen), { x: 0, y: 100, width: 1000, height: 800 });
});
