import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-side-applying", () => {
  test("net-extract-work-side-applying", () => {
    expect(validateUnderstood({ work: { side: "applying" } }).work?.side).toBe("seeking");
    expect(validateUnderstood({ work: { side: "both" } }).work?.side).toBe("both");
  });
});
