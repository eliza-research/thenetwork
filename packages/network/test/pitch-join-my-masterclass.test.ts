import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-masterclass", () => {
  test("pitch-join-my-masterclass", () => {
    expect(isPitchSlapMessage("Join my masterclass")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
