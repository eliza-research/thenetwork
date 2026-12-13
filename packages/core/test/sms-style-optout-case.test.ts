import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations missing_opt_out case", () => {
  it("accepts a lower-case stop instruction on first contact", () => {
    expect(styleViolations("Hi, reply stop to end these", { firstContact: true })).not.toContain("missing_opt_out");
    expect(styleViolations("Hi, reply STOP to end these", { firstContact: true })).not.toContain("missing_opt_out");
  });
  it("controls: no stop instruction still flags", () => {
    expect(styleViolations("Hi, reply yes to join", { firstContact: true })).toContain("missing_opt_out");
    expect(styleViolations("Hi, reply yes to join")).not.toContain("missing_opt_out");
  });
});
