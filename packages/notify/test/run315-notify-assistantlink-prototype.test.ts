import { describe, expect, test } from "vitest";
import { assistantLink } from "../src/links.ts";

describe("notify-assistantlink-prototype", () => {
  test("notify-assistantlink-prototype", () => {
    expect(() => assistantLink("toString" as never, "hi")).toThrow(/unknown assistant/);
    expect(assistantLink("claude", "hi there")).toContain(encodeURIComponent("hi there"));
  });
});
