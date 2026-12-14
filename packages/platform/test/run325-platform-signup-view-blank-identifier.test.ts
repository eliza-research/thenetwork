import { describe, expect, test } from "vitest";
import { signupAccountView } from "../src/sessions.ts";

describe("platform-signup-view-blank-identifier", () => {
  test("platform-signup-view-blank-identifier", () => {
    expect(() => signupAccountView("ntwrk" as never, "  ", null)).toThrow(); expect(() => signupAccountView("ntwrk" as never, "key1", " ")).toThrow();
    expect(signupAccountView("ntwrk" as never, "key1", null)).toHaveLength(64); expect(signupAccountView("ntwrk" as never, "key1", null)).not.toBe(signupAccountView("ntwrk" as never, "key2", null));
  });
});
