import { describe, expect, test, vi } from "vitest";
import { handleFeedRowKey } from "../web/feed-row-key.ts";

describe("handleFeedRowKey modifiers", () => {
  const row = {} as EventTarget;
  const press = (over: Record<string, unknown>) => {
    const onOpen = vi.fn();
    const event = {
      key: "Enter", type: "keydown", target: row, currentTarget: row, repeat: false,
      altKey: false, ctrlKey: false, metaKey: false,
      preventDefault: vi.fn(), stopPropagation: vi.fn(), ...over,
    };
    handleFeedRowKey(event as never, onOpen);
    return { onOpen, event };
  };

  test("a modified Enter or Space is a shortcut, not row activation", () => {
    for (const mod of ["altKey", "ctrlKey", "metaKey"] as const) {
      const enter = press({ [mod]: true });
      expect(enter.onOpen).not.toHaveBeenCalled();
      expect(enter.event.preventDefault).not.toHaveBeenCalled();
      const space = press({ key: " ", type: "keyup", [mod]: true });
      expect(space.onOpen).not.toHaveBeenCalled();
      expect(space.event.preventDefault).not.toHaveBeenCalled();
    }
  });

  test("plain Enter and Space still open the row", () => {
    expect(press({}).onOpen).toHaveBeenCalledOnce();
    expect(press({ key: " ", type: "keyup" }).onOpen).toHaveBeenCalledOnce();
  });
});
