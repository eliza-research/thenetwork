import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-researching", () => {
  test("net-extract-work-stage-researching", () => {
    expect(validateUnderstood({ work: { stage: "researching" } }).work?.stage).toBe("idea");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
