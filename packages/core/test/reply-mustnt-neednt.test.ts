import { describe, expect, test } from "vitest";
import { normalizeReplyText } from "../src/replies.ts";
describe("normalizeReplyText contraction stems", () => {
  test("mustnt, neednt and shant fold like cant", () => {
    expect(normalizeReplyText("mustnt")).toBe("mustn't");
    expect(normalizeReplyText("neednt")).toBe("needn't");
    expect(normalizeReplyText("shant")).toBe("shan't");
    expect(normalizeReplyText("cant")).toBe("can't");
  });
});
