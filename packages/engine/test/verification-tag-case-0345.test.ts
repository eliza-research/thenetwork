import { describe, expect, test } from "vitest";
import { verificationPassed } from "../src/packs/safety.ts";

describe("verificationPassed", () => {
  test("a padded or mixed-case failure tag still blocks the pass", () => {
    expect(verificationPassed(["verify:age:pass", " Verify:Age:Fail "], "age")).toBe(false);
  });

  test("a padded or mixed-case pass tag still passes on its own", () => {
    expect(verificationPassed([" Verify:Age:Pass "], "age")).toBe(true);
  });

  test("another check's failure does not block this check", () => {
    expect(verificationPassed(["verify:age:pass", "verify:liveness:fail"], "age")).toBe(true);
    expect(verificationPassed(["verify:age:pending"], "age")).toBe(false);
  });
});
