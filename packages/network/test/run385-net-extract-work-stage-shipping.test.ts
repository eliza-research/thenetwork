import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-shipping", () => {
  test("net-extract-work-stage-shipping", () => {
    expect(validateUnderstood({ work: { stage: "shipping" } }).work?.stage).toBe("launched");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
