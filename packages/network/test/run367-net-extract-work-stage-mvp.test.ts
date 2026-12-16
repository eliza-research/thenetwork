import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-mvp", () => {
  test("net-extract-work-stage-mvp", () => {
    expect(validateUnderstood({ work: { stage: "mvp" } }).work?.stage).toBe("prototype");
    expect(validateUnderstood({ work: { stage: "launched" } }).work?.stage).toBe("launched");
  });
});
