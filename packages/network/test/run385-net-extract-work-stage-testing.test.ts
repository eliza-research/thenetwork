import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-testing", () => {
  test("net-extract-work-stage-testing", () => {
    expect(validateUnderstood({ work: { stage: "testing" } }).work?.stage).toBe("prototype");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
