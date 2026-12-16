import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-scaling", () => {
  test("net-extract-work-stage-scaling", () => {
    expect(validateUnderstood({ work: { stage: "scaling" } }).work?.stage).toBe("revenue");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
