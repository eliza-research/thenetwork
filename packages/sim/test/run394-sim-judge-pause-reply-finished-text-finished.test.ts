import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-pause-reply-finished-text-finished", () => {
  test("sim-judge-pause-reply-finished-text-finished", () => {
    expect(hasPausePath("Reply finished to end these.")).toBe(true); expect(hasPausePath("Text finished to end these.")).toBe(true);
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true); expect(hasPausePath("Don't reply finished.")).toBe(false); expect(hasPausePath("Never text finished.")).toBe(false); expect(hasPausePath("Coffee Saturday?")).toBe(false);
    expect(hasPausePath("Don't ever reply finished.")).toBe(false);
    expect(hasPausePath("Do not ever text finished.")).toBe(false);
    expect(hasPausePath("Reply finished to end these.")).toBe(true);
  });
});
