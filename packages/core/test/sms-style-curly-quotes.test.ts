import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations curly typography", () => {
  it("flags pushy copy with a curly apostrophe", () => {
    expect(styleViolations("You won\u2019t believe this spot")).toContain("pushy");
    expect(styleViolations("You won't believe this spot")).toContain("pushy");
  });
  it("flags asks_cancel with a curly single quote", () => {
    expect(styleViolations("Reply \u2018cancel\u2019 to end")).toContain("asks_cancel");
    expect(styleViolations("Reply 'cancel' to end")).toContain("asks_cancel");
  });
  it("controls: ordinary curly text and Reply yes stay clean", () => {
    expect(styleViolations("It\u2019s a quiet spot near the park")).toEqual([]);
    expect(styleViolations("Reply yes to confirm")).toEqual([]);
  });
});
