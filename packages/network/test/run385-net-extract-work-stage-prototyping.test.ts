import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-prototyping", () => {
  test("net-extract-work-stage-prototyping", () => {
    expect(validateUnderstood({ work: { stage: "prototyping" } }).work?.stage).toBe("prototype");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
