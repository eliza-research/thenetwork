import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations lowercase stop", () => {
  test("reply stop counts as an opt-out", () => {
    expect(styleViolations("Hi, reply stop to opt out", { firstContact: true })).not.toContain("missing_opt_out");
    expect(styleViolations("Hi, reply STOP to opt out", { firstContact: true })).not.toContain("missing_opt_out");
    expect(styleViolations("Hi there", { firstContact: true })).toContain("missing_opt_out");
    expect(styleViolations("Hi, stopwatch sale", { firstContact: true })).toContain("missing_opt_out");
  });
});
