import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-side-recruiting", () => {
  test("net-extract-work-side-recruiting", () => {
    expect(validateUnderstood({ work: { side: "recruiting" } }).work?.side).toBe("offering");
    expect(validateUnderstood({ work: { side: "both" } }).work?.side).toBe("both");
  });
});
