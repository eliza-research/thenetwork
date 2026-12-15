import { describe, expect, test } from "vitest";
import { signupAccountView } from "../src/sessions.ts";

describe("plat-session-signup-view-blank-person", () => {
  test("plat-session-signup-view-blank-person", () => {
    expect(signupAccountView("slop" as never, "phone-key", "")).toBe(signupAccountView("slop" as never, "phone-key", null));
    expect(signupAccountView("slop" as never, "phone-key", "person-1")).not.toBe(signupAccountView("slop" as never, "phone-key", null));
  });
});
