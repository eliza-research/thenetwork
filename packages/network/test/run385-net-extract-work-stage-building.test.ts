import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-building", () => {
  test("net-extract-work-stage-building", () => {
    expect(validateUnderstood({ work: { stage: "building" } }).work?.stage).toBe("prototype");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
