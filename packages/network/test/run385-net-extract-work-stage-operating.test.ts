import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-operating", () => {
  test("net-extract-work-stage-operating", () => {
    expect(validateUnderstood({ work: { stage: "operating" } }).work?.stage).toBe("launched");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
