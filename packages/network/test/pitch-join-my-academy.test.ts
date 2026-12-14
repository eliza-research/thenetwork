import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-academy", () => {
  test("pitch-join-my-academy", () => {
    expect(isPitchSlapMessage("Join my academy")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
