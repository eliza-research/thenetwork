import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-commitment-after-hours", () => {
  test("net-extract-work-commitment-after-hours", () => {
    expect(validateUnderstood({ work: { commitment: "after_hours" } }).work?.commitment).toBe("nights_and_weekends");
    expect(validateUnderstood({ work: { commitment: "exploring" } }).work?.commitment).toBe("exploring");
  });
});
