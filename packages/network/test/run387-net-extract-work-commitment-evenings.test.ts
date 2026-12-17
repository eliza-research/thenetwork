import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-commitment-evenings", () => {
  test("net-extract-work-commitment-evenings", () => {
    expect(validateUnderstood({ work: { commitment: "evenings" } }).work?.commitment).toBe("nights_and_weekends");
    expect(validateUnderstood({ work: { commitment: "exploring" } }).work?.commitment).toBe("exploring");
  });
});
