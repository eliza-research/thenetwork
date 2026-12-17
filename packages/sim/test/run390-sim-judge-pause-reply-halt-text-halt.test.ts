import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-pause-reply-halt-text-halt", () => {
  test("sim-judge-pause-reply-halt-text-halt", () => {
    expect(hasPausePath("Reply halt to end these.")).toBe(true); expect(hasPausePath("Text halt to end these.")).toBe(true);
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true); expect(hasPausePath("Don't reply halt.")).toBe(false); expect(hasPausePath("Never text halt.")).toBe(false); expect(hasPausePath("Coffee Saturday?")).toBe(false);
  });
});
