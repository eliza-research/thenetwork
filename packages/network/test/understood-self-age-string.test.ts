import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood selfAge digit string", () => {
  test("a digit-string age reads like the numeric age", () => {
    expect(validateUnderstood({ selfAge: 34 }).selfAge).toBe(34);
    expect(validateUnderstood({ selfAge: "34" }).selfAge).toBe(34);
    expect(validateUnderstood({ selfAge: " 15 " }).selfAge).toBe(15);
  });

  test("a non-digit or out-of-range age still throws instead of being guessed", () => {
    expect(() => validateUnderstood({ selfAge: "fifteen" })).toThrow("bad_age");
    expect(() => validateUnderstood({ selfAge: 15.5 })).toThrow("bad_age");
    expect(() => validateUnderstood({ selfAge: "0" })).toThrow("bad_age");
  });
});
