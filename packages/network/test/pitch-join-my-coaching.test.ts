import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-coaching", () => {
  test("pitch-join-my-coaching", () => {
    expect(isPitchSlapMessage("Join my coaching")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
