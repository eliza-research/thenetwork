import { describe, expect, test } from "vitest";
import { asciiDigits } from "../src/guard.ts";

describe("asciiDigits mathematical digit styles", () => {
  test("each mathematical style reads as its own digits", () => {
    expect(asciiDigits("𝟏𝟐𝟑")).toBe("123");
    expect(asciiDigits("𝟙𝟚𝟛")).toBe("123");
    expect(asciiDigits("𝟭𝟮𝟯")).toBe("123");
    expect(asciiDigits("𝟷𝟸𝟹")).toBe("123");
    expect(asciiDigits("𝟶𝟷𝟸")).toBe("012");
  });

  test("plain and other-script digits keep their readings", () => {
    expect(asciiDigits("call 212")).toBe("call 212");
    expect(asciiDigits("१२३")).toBe("123");
    expect(asciiDigits("１２３")).toBe("123");
    expect(asciiDigits("no digits")).toBe("no digits");
  });
});
