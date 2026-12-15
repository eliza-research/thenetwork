import { describe, expect, test } from "vitest";
import { assistantLink } from "../src/links.ts";

describe("notify-assistantlink-lone-surrogate", () => {
  test("notify-assistantlink-lone-surrogate", () => {
    expect(assistantLink("claude", "hi \uD800 there")).toContain("%EF%BF%BD"); expect(assistantLink("claude", "hi \uDC00")).toContain("%EF%BF%BD");
    expect(assistantLink("claude", "hi there")).toContain("hi%20there");
  });
});
