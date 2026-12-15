import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("core-sms-stop-substring", () => {
  test("core-sms-stop-substring", () => {
    { expect(styleViolations("nonSTOP fun, reply yes", { firstContact: true })).toContain("missing_opt_out"); }
    { expect(styleViolations("Hi, reply STOP to end", { firstContact: true })).not.toContain("missing_opt_out"); }
  });
});
