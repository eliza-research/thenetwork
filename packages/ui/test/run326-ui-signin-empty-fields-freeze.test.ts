import { describe, expect, test } from "vitest";
import { emptySignInFields } from "../src/hooks/stepSignIn.ts";

describe("ui-signin-empty-fields-freeze", () => {
  test("ui-signin-empty-fields-freeze", () => {
    expect(Object.isFrozen(emptySignInFields)).toBe(true);
    expect(() => { (emptySignInFields as { phone: string }).phone = "x"; }).toThrow();
    expect(emptySignInFields.phone).toBe("");
  });
});
