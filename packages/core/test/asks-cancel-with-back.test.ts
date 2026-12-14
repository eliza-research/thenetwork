import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations asks_cancel forms", () => {
  test("reply-with and text-back spellings are flagged", () => {
    expect(styleViolations("Reply with CANCEL to end these messages.")).toContain("asks_cancel");
    expect(styleViolations("Text back CANCEL if you cannot make it.")).toContain("asks_cancel");
  });

  test("the direct form still flags and benign copy does not", () => {
    expect(styleViolations("Reply CANCEL to end.")).toContain("asks_cancel");
    expect(styleViolations("Reply yes if that works for you.")).not.toContain("asks_cancel");
  });
});
