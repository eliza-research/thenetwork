import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-seed", () => {
  test("net-extract-work-stage-seed", () => {
    expect(validateUnderstood({ work: { stage: "seed" } }).work?.stage).toBe("idea");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
