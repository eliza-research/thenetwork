import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-beta", () => {
  test("net-extract-work-stage-beta", () => {
    expect(validateUnderstood({ work: { stage: "beta" } }).work?.stage).toBe("prototype");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
