import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-live", () => {
  test("net-extract-work-stage-live", () => {
    expect(validateUnderstood({ work: { stage: "live" } }).work?.stage).toBe("launched");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
