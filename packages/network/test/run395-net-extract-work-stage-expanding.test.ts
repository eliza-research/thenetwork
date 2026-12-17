import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-stage-expanding", () => {
  test("net-extract-work-stage-expanding", () => {
    expect(validateUnderstood({ work: { stage: "expanding" } }).work?.stage).toBe("launched");
    expect(validateUnderstood({ work: { stage: "idea" } }).work?.stage).toBe("idea");
  });
});
