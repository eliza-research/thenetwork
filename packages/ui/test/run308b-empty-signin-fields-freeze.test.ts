import { describe, expect, test } from "vitest";
import { emptySignInFields } from "../src/hooks/stepSignIn.ts";

describe("empty sign-in fields", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(emptySignInFields)).toBe(true);
  });
});
