import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-validating", () => {
  test("net-extract-work-stage-validating", () => {
    expect(validateUnderstood({ work: { stage: "validating" } }).work?.stage).toBe("prototype");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
