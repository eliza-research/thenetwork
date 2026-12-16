import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-alpha", () => {
  test("net-extract-work-stage-alpha", () => {
    expect(validateUnderstood({ work: { stage: "alpha" } }).work?.stage).toBe("prototype");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
