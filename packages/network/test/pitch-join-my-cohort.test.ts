import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-cohort", () => {
  test("pitch-join-my-cohort", () => {
    expect(isPitchSlapMessage("Join my cohort")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
