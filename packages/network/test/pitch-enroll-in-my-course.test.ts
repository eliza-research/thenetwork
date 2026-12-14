import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-enroll-in-my-course", () => {
  test("pitch-enroll-in-my-course", () => {
    expect(isPitchSlapMessage("Enroll in my course")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
