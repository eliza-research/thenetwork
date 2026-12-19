import { expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

test("a first-contact text needs STOP as its own word, not inside another word", () => {
  expect(styleViolations("NONSTOP fun tonight. Reply STOPPED anytime.", { firstContact: true })).toContain("missing_opt_out");
  expect(styleViolations("Hi! Reply STOP to end.", { firstContact: true })).not.toContain("missing_opt_out");
});
