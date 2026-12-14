import { describe, expect, test } from "vitest";
import { escapeIcsText } from "../src/ics.ts";

describe("core-ics-lone-surrogate", () => {
  test("core-ics-lone-surrogate", () => {
    expect(escapeIcsText("meet \uD800there")).toBe("meet  there");
    expect(escapeIcsText("meet \u{1F600} there")).toBe("meet \u{1F600} there");
  });
});
