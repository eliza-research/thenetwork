import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-bootcamp", () => {
  test("pitch-join-my-bootcamp", () => {
    expect(isPitchSlapMessage("Join my bootcamp")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
