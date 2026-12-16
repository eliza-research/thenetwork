import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-side-looking", () => {
  test("net-extract-work-side-looking", () => {
    expect(validateUnderstood({ work: { side: "looking" } }).work?.side).toBe("seeking");
    expect(validateUnderstood({ work: { side: "seeking" } }).work?.side).toBe("seeking");
  });
});
