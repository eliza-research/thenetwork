import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-mastermind", () => {
  test("pitch-join-my-mastermind", () => {
    expect(isPitchSlapMessage("Join my mastermind")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
