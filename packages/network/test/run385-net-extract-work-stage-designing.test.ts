import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-designing", () => {
  test("net-extract-work-stage-designing", () => {
    expect(validateUnderstood({ work: { stage: "designing" } }).work?.stage).toBe("idea");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
