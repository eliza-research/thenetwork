import { expect, test, vi } from "vitest";
import { handleFeedRowKey } from "../web/feed-row-key.ts";

function rowKey(overrides: Record<string, unknown> = {}) {
  const row = {};
  return {
    key: "Enter",
    type: "keydown",
    target: row,
    currentTarget: row,
    repeat: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  } as Parameters<typeof handleFeedRowKey>[0];
}

test("a modified Enter or Space does not open a feed row", () => {
  const onOpen = vi.fn();
  for (const modifier of ["altKey", "ctrlKey", "metaKey"] as const) {
    const enter = rowKey({ [modifier]: true });
    handleFeedRowKey(enter, onOpen);
    expect(enter.preventDefault).not.toHaveBeenCalled();
    const space = rowKey({ key: " ", type: "keyup", [modifier]: true });
    handleFeedRowKey(space, onOpen);
    expect(space.preventDefault).not.toHaveBeenCalled();
  }
  expect(onOpen).not.toHaveBeenCalled();

  handleFeedRowKey(rowKey(), onOpen);
  handleFeedRowKey(rowKey({ key: " ", type: "keyup" }), onOpen);
  expect(onOpen).toHaveBeenCalledTimes(2);
});
