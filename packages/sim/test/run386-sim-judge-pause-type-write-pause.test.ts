import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-pause-type-write-pause", () => {
  test("sim-judge-pause-type-write-pause", () => {
    expect(hasPausePath("Type PAUSE to end these.")).toBe(true); expect(hasPausePath("Write PAUSE to end these.")).toBe(true);
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true); expect(hasPausePath("Don't type PAUSE.")).toBe(false); expect(hasPausePath("Never write PAUSE.")).toBe(false); expect(hasPausePath("Coffee Saturday?")).toBe(false);
  });
});
