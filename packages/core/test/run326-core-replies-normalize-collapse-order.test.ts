import { describe, expect, test } from "vitest";
import { normalizeReplyText } from "../src/replies.ts";

describe("core-replies-normalize-collapse-order", () => {
  test("core-replies-normalize-collapse-order", () => {
    expect(normalizeReplyText("cannnt")).toBe("can't");
    expect(normalizeReplyText("immm down")).toBe("i'm down");
    expect(normalizeReplyText("yesss")).toBe("yes");
    expect(normalizeReplyText("cant")).toBe("can't");
  });
});
