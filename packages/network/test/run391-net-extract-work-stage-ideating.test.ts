import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-ideating", () => {
  test("net-extract-work-stage-ideating", () => {
    expect(validateUnderstood({ work: { stage: "ideating" } }).work?.stage).toBe("idea");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
