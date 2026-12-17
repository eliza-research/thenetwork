import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-growing", () => {
  test("net-extract-work-stage-growing", () => {
    expect(validateUnderstood({ work: { stage: "growing" } }).work?.stage).toBe("launched");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
