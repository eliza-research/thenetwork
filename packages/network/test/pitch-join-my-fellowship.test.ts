import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-fellowship", () => {
  test("pitch-join-my-fellowship", () => {
    expect(isPitchSlapMessage("Join my fellowship")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
