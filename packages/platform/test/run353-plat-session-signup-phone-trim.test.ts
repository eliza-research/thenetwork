import { describe, expect, test } from "vitest";
import { signupAccountView } from "../src/sessions.ts";

describe("plat-session-signup-phone-trim", () => {
  test("plat-session-signup-phone-trim", () => {
    expect(signupAccountView("slop" as never, " abc ", " p1 ")).toBe(signupAccountView("slop" as never, "abc", "p1"));
    expect(signupAccountView("slop" as never, "abc", " ")).toBe(signupAccountView("slop" as never, "abc", null));
    expect(signupAccountView("slop" as never, "abc", "p1")).not.toBe(signupAccountView("slop" as never, "abd", "p1"));
  });
});
