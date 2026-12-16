import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-commitment-fulltime", () => {
  test("net-extract-work-commitment-fulltime", () => {
    expect(validateUnderstood({ work: { commitment: "fulltime" } }).work?.commitment).toBe("full_time");
    expect(validateUnderstood({ work: { commitment: "exploring" } }).work?.commitment).toBe("exploring");
  });
});
