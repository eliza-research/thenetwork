import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-collective", () => {
  test("pitch-join-my-collective", () => {
    expect(isPitchSlapMessage("Join my collective")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
