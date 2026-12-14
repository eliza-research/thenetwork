import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-symposium", () => {
  test("pitch-join-my-symposium", () => {
    expect(isPitchSlapMessage("Join my symposium")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
