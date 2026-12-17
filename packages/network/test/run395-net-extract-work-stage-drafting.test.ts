import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-drafting", () => {
  test("net-extract-work-stage-drafting", () => {
    expect(validateUnderstood({ work: { stage: "drafting" } }).work?.stage).toBe("idea");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
